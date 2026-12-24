/**
 * Versioned JSON editing DSL for agent-driven project edits.
 *
 * This module defines the wire contract and a pure runtime validator. It has
 * no React, DOM, browser-global or Three.js dependency: commands name stable
 * part and face ids on the canonical `ProjectDocument`, and a later runtime
 * layer applies an already-validated batch atomically.
 *
 * V1 commands:
 * - `add-part` creates one primitive from the editor's createPrimitivePart
 *   kinds at an explicit local transform with a deterministic stable id,
 *   optionally named, solid-coloured and parented to an existing group.
 * - `transform-part` replaces explicit position, rotation or scale fields on
 *   an existing part.
 * - `create-group`, `reparent-node` and `transform-group` expose the node
 *   hierarchy so agents can build rigs that survive export.
 * - `resize-part` scales one local axis of a part by a positive factor.
 * - `set-part` renames an existing part and/or recolours its unmapped faces
 *   without allocating a texture.
 * - `set-pivot` moves a part's saved pivot while preserving its resting world
 *   pose and compensating the parent-local position.
 * - `fill-face` paints the mapped texture pixels covered by one face's UV
 *   polygon, leaving its `baseColor` and unrelated texels untouched.
 * - `create-clip`, `update-clip`, `delete-clip`, `set-key`, `move-key` and
 *   `delete-key` author rigid-part animation on existing nodes.
 * - `animate-rotation` bakes a signed procedural spin about one local axis
 *   into ordinary pose keys on an existing clip: sampled at most every 90
 *   degrees so shortest-arc interpolation preserves signed full turns,
 *   premultiplied onto the node's working-document rest rotation, with an
 *   explicit reject/overwrite policy for overlapping keys.
 * - `animate-orbit`, `animate-oscillate` and `animate-pulse` bake multi-target
 *   parent-local motion (pivot orbits, sine offsets and scale pulses) into
 *   ordinary pose keys with per-target phase stagger
 *   (`phaseCycles + i * staggerCycles`), sharing the rotation baker's
 *   conflict, sampling and key-cap machinery; pulse keys store scale, which
 *   playback/export resolve against the rest scale for bare keys.
 * - `make-face-paintable` allocates a shared atlas slot and `draw-face-shape`
 *   rasterizes a line, outline, filled rectangle or filled ellipse through the
 *   resolved face paint window.
 * - `generate-height-from-paint`, `draw-height-shape`, `set-relief-strength`,
 *   `set-relief-enabled` and `remove-relief` author bounded surface relief
 *   (height/normal layer) on an existing paint page without raw PNG transfer
 *   (7t3.8); the `relief-pages` inspection query summarizes page relief costs.
 * - `set-group-pivot` moves a group's saved pivot while preserving its resting
 *   world pose, `capture-shared-rig` / `clear-shared-rig` declare or remove the
 *   project Shared Rig, and `close-loop` copies resolved frame-zero poses to
 *   the end frame of each open track in a looping clip.
 * - `set-edge-length`, `set-face-shading`, `cut-face` and `bevel-edge` expose
 *   the editor's discrete Shape-mode modeling operations on exact stored
 *   part, vertex and face ids discovered through topology inspection.
 * - `move-vertices` translates 1-256 distinct vertices of one part by one
 *   shared part-local delta through the editor's `translateVertices`
 *   kernel, preserving shared vertices, loops, UVs and shading.
 * - `pull-face` extrudes one face along its outward normal through the
 *   editor's `pullFaceWithUvs` kernel (explicit pull only), preserving the
 *   cap's paint while allocating paint for the new side quads.
 * - `inset-face` shrinks one face to its centre at the fixed editor scale
 *   through `insetFaceWithPaint`, preserving the centre's paint and
 *   reporting centre-then-border ids for follow-up commands.
 * - `align-parts` matches several parts' world-bounds centres on one axis
 *   to an explicit anchor part through `alignPartsToAnchor`, preserving
 *   the anchor, other coordinates, rotations, scales and pivots.
 * - `set-dimensions` sets exact part-local lengths (local mesh extent ×
 *   absolute local scale, before ancestors) on requested axes by
 *   adjusting only the signed local scale within resize-part bounds.
 * - `loft-profile` creates a tapered body through corresponding CCW
 *   profile rings at strictly increasing z (equal point counts, no
 *   resampling; cross-station self-intersection is not detected).
 * - `add-mesh` creates one editable part from indexed triangles/loops
 *   (exactly three indices per face in this step; count-first budget
 *   preflight, then shared-builder topology validation).
 * - `create-paint-sheet` allocates a fresh arbitrary-UV sheet (imported
 *   semantics, capped size) and maps one solid face onto it with
 *   pixel-centre fitted UVs, leaving slot pages untouched.
 * - `project-uv` reprojects 1-256 solid or same-sheet faces of one part
 *   into one continuous UV rectangle on a sheet via a shared projected
 *   AABB, preserving pixels and corner order.
 * - `transform-uv` numerically scales, quarter-turn rotates and offsets
 *   the UV loops of faces already on one sheet (pixel-centre coords,
 *   resultant out-of-bounds rejects naming faces; overlaps allowed).
 * - `set-sheet-layout` replaces one texture's named regions + lock flag;
 *   locked layouts accept only a pure unlock, and a shared before/after
 *   guard protects them across GUI and MCP geometry edits.
 * - `transform-parts` applies one world-space delta about the shared
 *   selection centre to explicit parts under distinct parents, and
 *   `group-parts` groups sibling parts under a new identity group.
 * - `weld-parts` fuses closed sibling solids into an explicit destination
 *   through the cancellable Weld worker. It runs only on the asynchronous
 *   desktop execution path; the synchronous API rejects it.
 * - `linear-array` declaratively repeats one part along a parent-local
 *   offset with deterministic `${idPrefix}-${step}` ids, duplicate-part
 *   copy semantics, and shared generation budgets preflighted across the
 *   whole batch before anything is created.
 * - `radial-array` repeats one part around a parent-local axis through an
 *   explicit pivot with the same ids, copy semantics and budgets; its
 *   endpoint rule is seam-free for a complete circle and inclusive for a
 *   partial arc.
 * - `radial-group-array` applies the same radial seam/include-source rules
 *   to a whole group subtree, stamping instance-group copies (optional
 *   source links, copied paint) with nested parts and budgets planned
 *   together before the first copy.
 * - `mirror-group` duplicates a whole group subtree as an editable mirrored
 *   hierarchy across the axis plane through the source root's parent origin,
 *   with remapped descendant ids and the shared budgets; locked nodes,
 *   authored keys and Shared Rig membership in the subtree reject explicitly.
 * - `scatter-parts` deterministically scatters copies of one part inside
 *   parent-local bounds from a mulberry32 seed (copies-only: the source is
 *   untouched), with sampled rotation/scale ranges, exclusion boxes and
 *   bounded placement attempts; an impossible request rejects before any
 *   copy is created.
 * - `create-arc` creates one editable open tubular arc (a circular tube
 *   swept along an XZ-plane arc about +Y) with explicit segment budgets,
 *   fan caps and add-part placement; its topology is preflighted against
 *   the shared expansion budgets before anything is created.
 * - `create-shape` creates one editable parametric solid through a
 *   strict `shape` discriminator (`superellipsoid`, a signed-power
 *   surface with independent latitude/longitude roundness, shared poles
 *   and a wrapped seam; `rounded-box`, a variable-radius XY outline
 *   extruded along Z with one sharp corner per zero radius and no
 *   duplicated tangent endpoints; `corner-wedge`, a footprint rising to
 *   four corner heights above its base with a deterministically split
 *   warped top; `airfoil`, a cambered section lofted along +Z with a
 *   tip scaled about its chord midpoint; `helix`, a circular tube swept
 *   along a signed-pitch centreline through the shared sweep core;
 *   `annular-sector`, a concentric ring sector about +Y whose partial
 *   spans close both radial ends and whose 360-degree span welds by
 *   index with no caps, with an optional bounded simple radial/axial
 *   contour normalized to the existing radii and height) with add-part
 *   placement and count-first budget preflight; exponent 1 is a plain
 *   ellipsoid.
 * - `create-surface` samples one rectangular control net (`points[u][v]`)
 *   rows then columns with the D02 helpers (linear bilinear or
 *   tensor-product Catmull-Rom) into one editable surface part: open axes
 *   retain both endpoints, wrapped axes (`wrapU`/`wrapV`) omit the
 *   repeated endpoint and join by index so a sleeve has one seam;
 *   planar cells stay quads, nonplanar cells split along the
 *   first-to-third diagonal, with worst-case counts preflighted before
 *   interpolation.
 * - `create-paired-control-surfaces` builds two mirrored control-surface
 *   parts under owned static attachment groups bound to one normalized
 *   station of an editable longitudinal-loft hull, persisting the paired
 *   recipe; hull profile updates recompute only those owned mount transforms
 *   while tracks below the mount groups survive.
 * - `lathe-profile` revolves one `(radius, height)` profile polyline
 *   about local +Y into a single editable lathed part (stepped tubular
 *   silhouettes and hollow cups), with axis-pole fans, optional closure
 *   caps and the same budget preflight; degenerate and self-intersecting
 *   profiles reject before anything is created.
 * - `sweep-profile` sweeps one 2D cross-section polygon along a bounded
 *   3D polyline path with deterministic parallel-transport frames (no
 *   Frenet frames), a linearly distributed closure-twist correction and
 *   explicit end caps; duplicate points, 175°+ reversals and invalid
 *   sections reject before anything is created.
 * - `recolor-faces` recolours every face matched by a reusable bounded
 *   `FaceSelector` (explicit ids XOR group/part scope with optional
 *   descendants, per-part face-index range and local-orientation
 *   criteria) in one atomic command, applying exact `fill-face`
 *   semantics to mapped faces and `set-part` solid semantics to
 *   unmapped faces.
 * - `paint-gradient` and `paint-stripes` paint every selector-matched
 *   face from a per-part part-local parameter `u`: the face centroid
 *   (mean of corner positions) projected on the normalized `direction`,
 *   normalized per part (zero extent gives `u = 0.5`). Gradient colour
 *   is piecewise-linear between strictly increasing stops (`Math.round`
 *   per channel, clamped outside the end offsets); stripes cycle a
 *   palette by `floor((u+phase)/period)`. Both apply exact
 *   `recolor-faces` per-face semantics atomically (one flat colour per
 *   face; a per-texel in-slot ramp is not produced).
 * - `create-material`, `update-material` and `delete-material` manage
 *   named reusable materials, and `assign-material` / `detach-material`
 *   set or clear their assignment on every face matched by the shared
 *   bounded `FaceSelector`. Appearance precedence: mapped texture first,
 *   then the assigned material colour on solid faces, then `baseColor`
 *   (a dangling assignment resolves as unassigned). Painting a solid
 *   assigned face clears its assignment; painting a mapped one keeps it.
 * - `simplify-parts` re-runs the editor Simplify Model coplanar seam merge
 *   over one scoped part set pinned by `previewRevision` to the matching
 *   read-only `simplify-preview` inspection query; a skipped scoped part
 *   strict-rejects the batch, unchanged parts are untouched, and no part
 *   is ever deleted.
 *
 * This slice defines and validates the full v1 wire contract. Animation and
 * paint execution land in later slices; until then the live API rejects those
 * commands explicitly rather than treating them as no-ops.
 *
 * Unknown versions, command names and fields are rejected. Errors are
 * structured so callers can report both the command index and the field.
 */

import {
  MAX_POINT_LIGHTS,
  MAX_SHEET_LAYOUT_REGIONS,
  validateAssetProfile,
  validateExtrasRecord,
  type AlphaMode,
  type JsonRecord,
  type Quaternion,
  type Rgba,
  type SheetRegionRect,
  type TextureLayout,
  type AmbientPresentationLight,
  type CameraBindingRecord,
  type CameraFramingShift,
  type DirectionalPresentationLight,
  type GrainRecord,
  type PointLightRecord,
  type Vec3,
} from '../editor/document'
import { ANIMATION_FPS } from '../editor/animationTypes'
import type { ViewportStatsInspectionResult } from '../viewport/viewportFrameReceipt'

export type { ViewportStatsInspectionResult } from '../viewport/viewportFrameReceipt'

import type {
  BulkPartScope,
} from '../editor/bulkEditPlanner'
import type {
  SocketFitErrorCode,
  SocketSpanReport,
} from '../scene/socketFit'
import type {
  PrimitiveKind,
  RoundPrimitiveSegments,
} from '../editor/primitives'
import {
  validateLatheProfilePoints,
  validateLoftStations,
  validateSweepPathPoints,
  validateSweepSectionPoints,
  sweepInitialTangent,
  sweepSectionAxisIsParallel,
  type LatheProfilePoint,
  type LoftStation,
  type SweepSectionPoint,
} from '../editor/primitives'
import {
  validateParametricStationList,
  type ParametricLoftAxis,
  type ParametricLoftInterpolationMode,
  type ParametricStationInput,
} from '../editor/procedural/parametricLoft'
import {
  validateLoftCapInput,
  validateOutlineStationList,
  type LoftCapInput,
  type OutlineLoftInterpolationMode,
  type OutlineStationInput,
} from '../editor/procedural/loftEnds'
import {
  resolveSweepPath,
  type SweepPathInterpolationMode,
} from '../editor/procedural/splineSweep'
import {
  validateTaperProfile,
  validateTaperRegion,
  type TaperProfileKnot,
  type TaperRegion,
} from '../editor/procedural/profileTaper'
import { validateTwistAngle } from '../editor/procedural/twistPart'
import { validateShearFactor } from '../editor/procedural/shearPart'
import {
  validateSmoothIterations,
  validateSmoothStrength,
} from '../editor/procedural/smoothPart'
import {
  validateDisplaceAmplitude,
  validateDisplaceSeed,
} from '../editor/procedural/displacePart'
import { validateSubdivideSegments } from '../editor/procedural/subdividePart'
import { validateShellThickness } from '../editor/procedural/shellPart'
import { validateAnnularContour } from '../editor/procedural/annularSector'
import {
  validateConformDirection,
  validateConformMaxDistance,
} from '../editor/procedural/conformPart'
import { MAX_BRIDGE_LOOP, MIN_BRIDGE_LOOP } from '../editor/procedural/bridgeLoops'
import { isValidSharedRigName } from '../editor/sharedRig'
import type {
  SharedRigDiagnostic,
  SharedRigRestPose,
} from '../editor/sharedRig'
import {
  ADD_PART_DECLARATION,
  ALIGN_PARTS_DECLARATION,
  MAX_ALIGN_PARTS,
  SET_DIMENSIONS_DECLARATION,
  LOFT_PROFILE_DECLARATION,
  ADD_MESH_DECLARATION,
  MAX_MESH_FACE_INDICES,
  MIN_MESH_FACE_INDICES,
  CREATE_PAINT_SHEET_DECLARATION,
  ALLOCATE_FACE_REGION_DECLARATION,
  PROJECT_UV_DECLARATION,
  PROJECT_UV_PLANE_VALUES,
  TRANSFORM_UV_DECLARATION,
  SET_SHEET_LAYOUT_DECLARATION,
  MAX_PROJECT_FACES,
  MAX_TRANSFORM_UV_SCALE,
  MAX_SHEET_DIMENSION,
  MAX_SHEET_PIXELS,
  MAX_LOFT_POINTS,
  MAX_LOFT_STATIONS,
  MIN_LOFT_POINTS,
  MIN_LOFT_STATIONS,
  MAX_PARAMETRIC_LOFT_EXPONENT,
  MAX_PARAMETRIC_LOFT_INTERVALS,
  MAX_PARAMETRIC_LOFT_SEGMENTS,
  MIN_PARAMETRIC_LOFT_EXPONENT,
  MIN_PARAMETRIC_LOFT_SEGMENTS,
  PARAMETRIC_LOFT_INTERPOLATION_VALUES,
  PARAMETRIC_LOFT_PROFILE_MODE_VALUES,
  PARAMETRIC_SECTION_SHAPE_VALUES,
  OUTLINE_LOFT_INTERPOLATION_VALUES,
  OUTLINE_LOFT_PROFILE_MODE_VALUES,
  MIN_OUTLINE_LOFT_SEGMENTS,
  MAX_OUTLINE_LOFT_SEGMENTS,
  LOFT_CAP_TYPE_VALUES,
  MIN_ROUND_CAP_STEPS,
  MAX_ROUND_CAP_STEPS,
  ANIMATE_MOTION_CONFLICT_VALUES,
  ANIMATE_ORBIT_DECLARATION,
  ANIMATE_OSCILLATE_DECLARATION,
  ANIMATE_PULSE_DECLARATION,
  ANIMATE_ROTATION_CONFLICT_VALUES,
  ANIMATE_ROTATION_DECLARATION,
  BEVEL_EDGE_DECLARATION,
  BEVEL_EDGE_SEGMENT_VALUES,
  CAPTURE_SHARED_RIG_DECLARATION,
  CLEAR_SHARED_RIG_DECLARATION,
  BIND_SKIN_DECLARATION,
  SET_SKIN_WEIGHTS_DECLARATION,
  BIND_PROCEDURAL_CHAIN_DECLARATION,
  TRANSFER_WEIGHTS_DECLARATION,
  REPLACE_COMPONENT_DECLARATION,
  EXCHANGE_WEIGHTED_MODULE_DECLARATION,
  SKIN_WEIGHT_MODE_VALUES,
  MAX_SKIN_ROWS_PER_COMMAND,
  MAX_SKIN_INFLUENCES_PER_ROW,
  CLOSE_LOOP_DECLARATION,
  REPEAT_NODE_TRACKS_DECLARATION,
  CUT_FACE_DECLARATION,
  CUT_FACE_MAX_FRACTION,
  CUT_FACE_MIN_FRACTION,
  CREATE_ARC_DECLARATION,
  CREATE_SHAPE_DECLARATION,
  UPDATE_ANNULAR_RECIPE_DECLARATION,
  UPDATE_LONGITUDINAL_LOFT_DECLARATION,
  BAKE_RECIPE_DECLARATION,
  UPDATE_RADIAL_ASSEMBLY_DECLARATION,
  CREATE_SHAPE_VALUES,
  CREATE_SURFACE_DECLARATION,
  CREATE_PAIRED_CONTROL_SURFACES_DECLARATION,
  MAX_SURFACE_CONTROL_AXIS,
  MAX_SURFACE_SEGMENTS,
  MIN_SURFACE_CONTROL_AXIS,
  MIN_SURFACE_SEGMENTS,
  SURFACE_INTERPOLATION_VALUES,
  MAX_SUPERELLIPSOID_EXPONENT,
  MAX_SUPERELLIPSOID_RINGS,
  MAX_SUPERELLIPSOID_SEGMENTS,
  MIN_SUPERELLIPSOID_EXPONENT,
  MIN_SUPERELLIPSOID_RINGS,
  MIN_SUPERELLIPSOID_SEGMENTS,
  CORNER_COUNT,
  MAX_CORNER_STEPS,
  MAX_ROUNDED_LOOP_POINTS,
  MIN_CORNER_STEPS,
  MAX_AXIAL_SEGMENTS,
  MAX_AXIAL_STEPS,
  MIN_AXIAL_SEGMENTS,
  MIN_AXIAL_STEPS,
  MAX_AIRFOIL_SEGMENTS,
  MIN_AIRFOIL_SEGMENTS,
  MAX_HELIX_SEGMENTS,
  MAX_HELIX_STEPS,
  MIN_HELIX_SEGMENTS,
  MIN_HELIX_STEPS,
  MIN_HELIX_STEPS_PER_TURN,
  MAX_ANNULAR_SEGMENTS,
  MIN_ANNULAR_SEGMENTS,
  ASSIGN_MATERIAL_DECLARATION,
  CREATE_CLIP_DECLARATION,
  CREATE_MATERIAL_DECLARATION,
  DELETE_MATERIAL_DECLARATION,
  DETACH_MATERIAL_DECLARATION,
  FACE_ORIENTATION_SIGN_VALUES,
  MAX_DRAW_FACE_SHAPE_TEXEL_VISITS,
  MAX_DRAW_FACE_SHAPES,
  MAX_FACE_SELECTOR_IDS,
  MAX_GRADIENT_STOPS,
  MAX_RECOLORED_FACES_PER_COMMAND,
  MAX_STRIPE_COLORS,
  MIN_GRADIENT_STOPS,
  MIN_STRIPE_COLORS,
  PAINT_GRADIENT_DECLARATION,
  PAINT_STRIPES_DECLARATION,
  RECOLOR_FACES_DECLARATION,
  REMAP_SOLID_PALETTE_DECLARATION,
  LATHE_PROFILE_DECLARATION,
  SWEEP_PROFILE_DECLARATION,
  MAX_SPLINE_SWEEP_STEPS,
  MIN_SPLINE_SWEEP_STEPS,
  SWEEP_PATH_INTERPOLATION_VALUES,
  EXTRUDE_PROFILE_DECLARATION,
  PANELIZE_QUAD_DECLARATION,
  WRAP_AROUND_DECLARATION,
  MAX_LATHE_PROFILE_POINTS,
  MAX_LATHE_SEGMENTS,
  MIN_LATHE_PROFILE_POINTS,
  MIN_LATHE_SEGMENTS,
  CREATE_GROUP_DECLARATION,
  CREATE_SOCKET_DECLARATION,
  SNAP_SOCKETS_DECLARATION,
  SAVE_CAMERA_DECLARATION,
  SET_PRESENTATION_DECLARATION,
  SET_CAMERA_KEY_DECLARATION,
  REPLACE_CAMERA_KEYS_DECLARATION,
  MOVE_CAMERA_KEY_DECLARATION,
  DELETE_CAMERA_KEY_DECLARATION,
  BIND_CAMERA_DECLARATION,
  DETACH_CAMERA_DECLARATION,
  MAX_CAMERA_KEYS_PER_COMMAND,
  CAMERA_KEY_COORDINATE_SPACE_VALUES,
  DELETE_CLIP_DECLARATION,
  DELETE_KEY_DECLARATION,
  DELETE_PART_DECLARATION,
  DELETE_GROUP_DECLARATION,
  DRAW_FACE_SHAPE_DECLARATION,
  DRAW_FACE_SHAPES_DECLARATION,
  DRAW_FACE_SHAPE_KIND_VALUES,
  GENERATE_HEIGHT_FROM_PAINT_DECLARATION,
  DRAW_HEIGHT_SHAPE_DECLARATION,
  SET_RELIEF_STRENGTH_DECLARATION,
  SET_RELIEF_ENABLED_DECLARATION,
  REMOVE_RELIEF_DECLARATION,
  HEIGHT_SEED_SCOPE_VALUES,
  MAX_RELIEF_TEXELS_PER_COMMAND,
  MAX_RELIEF_STRENGTH,
  MIN_RELIEF_STRENGTH,
  MAX_HEIGHT_VALUE,
  MIN_HEIGHT_VALUE,
  PAINT_PATTERN_DECLARATION,
  PAINT_PATTERN_VALUES,
  PAINT_SLAT_AXIS_VALUES,
  INDUSTRIAL_PANELS_DECLARATION,
  MAX_INDUSTRIAL_PANEL_PITCH,
  MAX_PAINT_PATTERN_FACES,
  MAX_PAINT_PATTERN_GRID_AXIS,
  DUPLICATE_PART_DECLARATION,
  EDIT_AXIS_VALUES,
  EDIT_BATCH_ENVELOPE_DECLARATION,
  EDIT_COMMAND_DECLARATIONS,
  EDIT_COORDINATE_SPACE_VALUES,
  EDIT_DSL_VERSION,
  FILL_FACE_DECLARATION,
  GROUP_PARTS_DECLARATION,
  LINEAR_ARRAY_DECLARATION,
  MAKE_FACE_PAINTABLE_DECLARATION,
  MIRROR_GROUP_DECLARATION,
  DUPLICATE_GROUP_DECLARATION,
  INSTANCE_GROUP_DECLARATION,
  MAKE_UNIQUE_DECLARATION,
  REFRESH_INSTANCES_DECLARATION,
  SET_INSTANCE_MATERIAL_OVERRIDE_DECLARATION,
  SET_INSTANCE_PAINT_OVERRIDE_DECLARATION,
  CLEAR_INSTANCE_PAINT_OVERRIDE_DECLARATION,
  MAX_INSTANCE_PLACEMENTS,
  SCATTER_PARTS_DECLARATION,
  MAX_BATCH_COMMANDS,
  MAX_BATCH_CHUNKS,
  MAX_BATCH_LABEL_LENGTH,
  MAX_BULK_EDIT_PARTS,
  MAX_BULK_EDIT_PREVIEW_IDS,
  MAX_CLIP_NAME_LENGTH,
  MAX_COLOR_CHANNEL,
  MAX_GENERATED_FACES_PER_BATCH,
  MAX_MOVE_VERTICES,
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_EXPANSION_STEPS_PER_COMMAND,
  MAX_EXPANSION_WORK_PER_BATCH,
  MAX_ANIMATE_KEYS_PER_COMMAND,
  MAX_ANIMATE_ORBIT_CYCLES,
  MAX_ANIMATE_OSCILLATE_CYCLES,
  MAX_ANIMATE_MOTION_KEYS,
  MAX_ANIMATE_ROTATION_KEYS,
  MAX_ANIMATE_ROTATION_TURNS,
  MAX_ANIMATE_TARGET_NODES,
  SAMPLES_PER_CYCLE,
  MAX_ARC_SEGMENTS,
  MAX_ARC_SPAN_DEGREES,
  MAX_ARC_TUBE_SEGMENTS,
  MAX_GENERATED_PARTS_PER_BATCH,
  MAX_RADIAL_SWEEP_DEGREES,
  MAX_ROTATION_STEP_DEGREES,
  MAX_RESIZE_FACTOR,
  MAX_SCATTER_ATTEMPTS_PER_COMMAND,
  MAX_SCATTER_ATTEMPTS_PER_COPY,
  MAX_SCATTER_EXCLUSIONS_PER_COMMAND,
  MAX_SCATTER_ROTATION_DEGREES,
  MAX_SCATTER_SEED,
  MAX_STABLE_ID_LENGTH,
  MIN_ARC_SEGMENTS,
  MIN_ARC_TUBE_SEGMENTS,
  MIN_COLOR_CHANNEL,
  MIN_EXPANSION_STEPS,
  MIN_QUATERNION_LENGTH,
  MIN_RESIZE_FACTOR,
  MOVE_KEY_DECLARATION,
  MOVE_VERTICES_DECLARATION,
  RANDOMIZE_VERTICES_DECLARATION,
  TAPER_PART_DECLARATION,
  TAPER_PART_INTERPOLATION_VALUES,
  BEND_PART_DECLARATION,
  TWIST_PART_DECLARATION,
  SHEAR_PART_DECLARATION,
  SMOOTH_PART_DECLARATION,
  DISPLACE_PART_DECLARATION,
  SUBDIVIDE_PART_DECLARATION,
  SHELL_PART_DECLARATION,
  CONFORM_PART_DECLARATION,
  BRIDGE_LOOPS_DECLARATION,
  BULK_EDIT_PARTS_DECLARATION,
  BULK_NAME_FILTER_KINDS,
  CONNECT_POINTS_DECLARATION,
  DETAIL_PRESET_DECLARATION,
  DETAIL_PRESET_VALUES,
  DISTRIBUTE_DETAILS_DECLARATION,
  MAX_DETAIL_DENSITY,
  MAX_DETAIL_KEEP_OUTS,
  MAX_DETAIL_PRESET_COPIES,
  MAX_DISTRIBUTE_FACES,
  CONNECT_PRIMITIVE_VALUES,
  PULL_FACE_DECLARATION,
  INSET_FACE_DECLARATION,
  PRIMITIVE_KIND_VALUES,
  RADIAL_ARRAY_DECLARATION,
  RADIAL_GROUP_ARRAY_DECLARATION,
  REPARENT_NODE_DECLARATION,
  RESIZE_PART_DECLARATION,
  ROUND_PRIMITIVE_KIND_VALUES,
  ROUND_PRIMITIVE_SEGMENT_VALUES,
  SET_EDGE_LENGTH_DECLARATION,
  SET_FACE_SHADING_DECLARATION,
  SET_GROUP_PIVOT_DECLARATION,
  SET_KEY_DECLARATION,
  SET_ASSET_PROFILE_DECLARATION,
  SET_METADATA_DECLARATION,
  SET_PART_DECLARATION,
  SET_PIVOT_DECLARATION,
  SIMPLIFY_PARTS_DECLARATION,
  PACK_PARTS_DECLARATION,
  SET_PRIMITIVE_SEGMENTS_DECLARATION,
  STABLE_ID_PATTERN_SOURCE,
  ALIGN_AXIS_DECLARATION,
  DISTRIBUTE_ALONG_AXIS_DECLARATION,
  LOOK_AT_DECLARATION,
  ROTATE_AROUND_POINT_DECLARATION,
  ATTACH_TO_NODE_DECLARATION,
  FIT_BETWEEN_DECLARATION,
  PLACE_ON_FACE_DECLARATION,
  OFFSET_ALONG_AXIS_DECLARATION,
  ROTATE_GROUP_DECLARATION,
  ROTATE_NODE_DECLARATION,
  SET_WORLD_TRANSFORM_DECLARATION,
  TRANSFORM_GROUP_DECLARATION,
  TRANSFORM_PART_DECLARATION,
  TRANSFORM_PARTS_DECLARATION,
  UPDATE_CLIP_DECLARATION,
  UPDATE_MATERIAL_DECLARATION,
  WELD_PARTS_DECLARATION,
} from './editBatchDeclarations'

/**
 * Shared envelope limits and field metadata live in
 * `editBatchDeclarations.ts`, the single source consumed by both this
 * validator and the generated MCP schema. Re-exported here so existing
 * importers keep one entry point.
 */
export {
  ANIMATE_MOTION_CONFLICT_VALUES,
  ANIMATE_ROTATION_CONFLICT_VALUES,
  BEVEL_EDGE_SEGMENT_VALUES,
  CUT_FACE_MAX_FRACTION,
  CUT_FACE_MIN_FRACTION,
  EDIT_DSL_VERSION,
  FACE_ORIENTATION_SIGN_VALUES,
  MAX_ANIMATE_KEYS_PER_COMMAND,
  MAX_ANIMATE_ORBIT_CYCLES,
  MAX_ANIMATE_OSCILLATE_CYCLES,
  MAX_ANIMATE_MOTION_KEYS,
  MAX_ANIMATE_ROTATION_KEYS,
  MAX_ANIMATE_ROTATION_TURNS,
  MAX_ANIMATE_TARGET_NODES,
  MAX_ALIGN_PARTS,
  SAMPLES_PER_CYCLE,
  MAX_ROTATION_STEP_DEGREES,
  MAX_ARC_SEGMENTS,
  MAX_ARC_SPAN_DEGREES,
  MAX_ARC_TUBE_SEGMENTS,
  CREATE_SHAPE_VALUES,
  MAX_SURFACE_CONTROL_AXIS,
  MAX_SURFACE_SEGMENTS,
  MIN_SURFACE_CONTROL_AXIS,
  MIN_SURFACE_SEGMENTS,
  SURFACE_INTERPOLATION_VALUES,
  MAX_SPLINE_SWEEP_STEPS,
  MIN_SPLINE_SWEEP_STEPS,
  SWEEP_PATH_INTERPOLATION_VALUES,
  CORNER_COUNT,
  MAX_CORNER_STEPS,
  MAX_ROUNDED_LOOP_POINTS,
  MIN_CORNER_STEPS,
  MAX_AXIAL_SEGMENTS,
  MAX_AXIAL_STEPS,
  MIN_AXIAL_SEGMENTS,
  MIN_AXIAL_STEPS,
  MAX_AIRFOIL_SEGMENTS,
  MIN_AIRFOIL_SEGMENTS,
  MAX_HELIX_SEGMENTS,
  MAX_HELIX_STEPS,
  MIN_HELIX_SEGMENTS,
  MIN_HELIX_STEPS,
  MIN_HELIX_STEPS_PER_TURN,
  MAX_ANNULAR_SEGMENTS,
  MIN_ANNULAR_SEGMENTS,
  MAX_SUPERELLIPSOID_EXPONENT,
  MAX_SUPERELLIPSOID_RINGS,
  MAX_SUPERELLIPSOID_SEGMENTS,
  MAX_LATHE_PROFILE_POINTS,
  MAX_LATHE_SEGMENTS,
  MAX_LOFT_POINTS,
  MAX_LOFT_STATIONS,
  MAX_PARAMETRIC_LOFT_EXPONENT,
  MAX_PARAMETRIC_LOFT_INTERVALS,
  MAX_PARAMETRIC_LOFT_SEGMENTS,
  MIN_PARAMETRIC_LOFT_EXPONENT,
  MIN_PARAMETRIC_LOFT_SEGMENTS,
  PARAMETRIC_LOFT_INTERPOLATION_VALUES,
  PARAMETRIC_LOFT_PROFILE_MODE_VALUES,
  PARAMETRIC_SECTION_SHAPE_VALUES,
  OUTLINE_LOFT_INTERPOLATION_VALUES,
  OUTLINE_LOFT_PROFILE_MODE_VALUES,
  MIN_OUTLINE_LOFT_SEGMENTS,
  MAX_OUTLINE_LOFT_SEGMENTS,
  LOFT_CAP_TYPE_VALUES,
  MIN_ROUND_CAP_STEPS,
  MAX_ROUND_CAP_STEPS,
  MAX_SHEET_DIMENSION,
  MAX_SHEET_PIXELS,
  MAX_PROJECT_FACES,
  MAX_TRANSFORM_UV_SCALE,
  MAX_BATCH_COMMANDS,
  MAX_BATCH_CHUNKS,
  MAX_BATCH_LABEL_LENGTH,
  MAX_BULK_EDIT_PARTS,
  MAX_BULK_EDIT_PREVIEW_IDS,
  MAX_CLIP_NAME_LENGTH,
  MAX_COLOR_CHANNEL,
  MAX_FACE_SELECTOR_IDS,
  MAX_GENERATED_FACES_PER_BATCH,
  MAX_GRADIENT_STOPS,
  MAX_STRIPE_COLORS,
  MAX_DRAW_FACE_SHAPE_TEXEL_VISITS,
  MAX_DRAW_FACE_SHAPES,
  MAX_RELIEF_TEXELS_PER_COMMAND,
  MAX_RELIEF_STRENGTH,
  MIN_RELIEF_STRENGTH,
  MAX_HEIGHT_VALUE,
  MIN_HEIGHT_VALUE,
  HEIGHT_SEED_SCOPE_VALUES,
  MAX_PAINT_PATTERN_FACES,
  MAX_PAINT_PATTERN_GRID_AXIS,
  MAX_INDUSTRIAL_PANEL_PITCH,
  PAINT_PATTERN_VALUES,
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_EXPANSION_STEPS_PER_COMMAND,
  MAX_EXPANSION_WORK_PER_BATCH,
  MAX_GENERATED_PARTS_PER_BATCH,
  MAX_CAMERA_KEYS_PER_COMMAND,
  CAMERA_KEY_COORDINATE_SPACE_VALUES,
  MAX_MOVE_VERTICES,
  MAX_RADIAL_SWEEP_DEGREES,
  MAX_RECOLORED_FACES_PER_COMMAND,
  MAX_RESIZE_FACTOR,
  MAX_SCATTER_ATTEMPTS_PER_COMMAND,
  MAX_SCATTER_ATTEMPTS_PER_COPY,
  MAX_SCATTER_EXCLUSIONS_PER_COMMAND,
  MAX_SCATTER_ROTATION_DEGREES,
  MAX_SCATTER_SEED,
  MAX_STABLE_ID_LENGTH,
  MIN_ARC_SEGMENTS,
  MIN_ARC_TUBE_SEGMENTS,
  MIN_SUPERELLIPSOID_EXPONENT,
  MIN_SUPERELLIPSOID_RINGS,
  MIN_SUPERELLIPSOID_SEGMENTS,
  MIN_COLOR_CHANNEL,
  MIN_EXPANSION_STEPS,
  MIN_GRADIENT_STOPS,
  MIN_LATHE_PROFILE_POINTS,
  MIN_STRIPE_COLORS,
  MIN_LATHE_SEGMENTS,
  MIN_LOFT_POINTS,
  MIN_LOFT_STATIONS,
  MIN_QUATERNION_LENGTH,
  MIN_RESIZE_FACTOR,
}
export type EditDslVersion = typeof EDIT_DSL_VERSION

/** Default final frame for a clip created without an explicit endFrame. */
export const DEFAULT_CLIP_END_FRAME = ANIMATION_FPS

/** Default loop flag for a clip created without an explicit loop. */
export const DEFAULT_CLIP_LOOP = false

/** Maximum number of rows in one clip or key inspection page. */
export const MAX_INSPECTION_PAGE_ROWS = 64

/** Maximum target nodes one `motion-analysis` request may sample. */
export const MAX_MOTION_ANALYSIS_TARGETS = 16

/** Maximum sampled poses (frames) one `motion-analysis` request may evaluate. */
export const MAX_MOTION_ANALYSIS_POSES = 256

/**
 * Maximum explicit clearance pairs one `motion-analysis` request may name,
 * independent of the target-node cap. Each pair measures two stored parts.
 */
export const MAX_MOTION_ANALYSIS_PAIRS = 16

/**
 * Maximum transformed mesh-vertex samples across one `motion-analysis`
 * request (target vertices per evaluated pose summed over every pose). Work
 * stops before a pose that would exceed the cap and reports the remainder.
 */
export const MAX_MOTION_ANALYSIS_VERTEX_SAMPLES = 250_000

/**
 * Maximum triangle-pair surface checks across one `motion-analysis` request,
 * shared by every explicit pair and sampled frame. Conservative AABB and
 * per-triangle bounds prune exact tests but every considered triangle pair
 * consumes one unit. Exhaustion stops deterministically and reports the
 * unmeasured remainder.
 */
export const MAX_MOTION_ANALYSIS_SURFACE_CHECKS = 250_000

/**
 * Maximum serialized UTF-8 bytes of returned `motion-analysis` target rows.
 * When the next target row would exceed the cap it is omitted and reported in
 * `unmeasuredTargetIds` with `truncation.reason: "result-budget"`.
 */
export const MAX_MOTION_ANALYSIS_RESULT_BYTES = 12 * 1024

/**
 * Maximum rows returned in each surface-analysis ranked list (base colors,
 * solid colors and material bindings). Additional distinct rows are counted
 * by the omitted totals instead of truncated silently.
 */
export const MAX_SURFACE_ANALYSIS_TOP_ROWS = 32

/**
 * UTF-8 byte budget for the `sheets` array of one surface-analysis page.
 * Sheets also share the 64-row inspection page cap, so a page is bounded by
 * whichever limit binds first and always holds at least one row.
 */
export const MAX_SURFACE_ANALYSIS_SHEETS_PAGE_BYTES = 4000

/**
 * Decoded-pixel work budget for opt-in `includeSheetEvidence` measurement in
 * one `surface-analysis` request (4m0.5). Color RGBA bytes and decoded normal
 * layer bytes (PNG canonical RGBA or height grayscale) are summed across
 * sheets actually measured on the requested page; a sheet that would exceed
 * the remaining budget is left unmeasured with explicit partial reason rather
 * than silently skipped. Cached evidence requires no new decode work.
 */
export const MAX_SURFACE_ANALYSIS_EVIDENCE_DECODED_BYTES = 4 * 1024 * 1024

/**
 * Maximum mapping rows returned by one solid-color consolidation proposal
 * (4m0.11). Rows are ranked by original face count descending then RGBA
 * ascending; exact totals and omitted face counts stay on the result. Apply
 * plans are additionally bounded by the existing recolor-faces selector and
 * batch-command caps, not by this presentation cap.
 */
export const MAX_COLOR_CONSOLIDATION_MAPPING_ROWS = 64

/** Maximum changed part ids echoed by one solid-color consolidation proposal. */
export const MAX_COLOR_CONSOLIDATION_PART_IDS = 64

/**
 * UTF-8 byte budget for the `groups` array of one summary page. The page
 * also carries totals and a cursor, so this stays below 5,000 bytes of
 * structured JSON for any page whose rows are each within budget.
 */
export const MAX_SUMMARY_GROUPS_PAGE_BYTES = 4000

/**
 * UTF-8 byte budget for the `pages` array of one relief-pages page
 * (7t3.8). Pages also carry the shared 64-row cap
 * ({@link MAX_INSPECTION_PAGE_ROWS}), so a page is bounded by whichever
 * limit binds first and always holds at least one row.
 */
export const MAX_RELIEF_PAGES_PAGE_BYTES = 4000

/**
 * UTF-8 byte budget for the `items` array of one groups page. Pages also
 * carry the shared 64-row cap ({@link MAX_INSPECTION_PAGE_ROWS}), so a page
 * is bounded by whichever limit binds first and always holds at least one
 * row.
 */
export const MAX_GROUPS_PAGE_BYTES = 4000

/**
 * UTF-8 byte budget for the `items` array of one scoped parts or faces page.
 * Pages also carry the shared 64-row cap ({@link MAX_INSPECTION_PAGE_ROWS}),
 * so a page is bounded by whichever limit binds first and always holds at
 * least one row.
 */
export const MAX_PARTS_FACES_PAGE_BYTES = 4000

/**
 * UTF-8 byte budget for each ranked list (`parts` and `groups`) of one
 * geometry-budget page ({@link GeometryInspectionResult}). The two lists
 * share one cursor offset, so a page advances both lists by the same row
 * count (the smaller of the two lists' fitting counts); each list stays
 * within this budget and always holds at least one row when non-empty.
 */
export const MAX_GEOMETRY_PAGE_BYTES = 4000

/**
 * Maximum candidate rows returned by one geometry query, across all
 * candidate kinds (duplicate-mesh, hidden-part, enclosed-part).
 * {@link GeometryInspectionResult.totalCandidateCount} stays exact when
 * the list is capped and `candidatesTruncated` flags the cap.
 */
export const MAX_GEOMETRY_CANDIDATES = 64

/**
 * Maximum world-AABB pair comparisons performed by the enclosed-part
 * search of one geometry query, in document order over scoped
 * vertex-bearing parts. When the scoped pairs exceed the budget the
 * search stops deterministically, `searchTruncated` is set and
 * `pairChecksPerformed` reports the comparisons actually made; candidates
 * found before the stop are still returned (partial results).
 */
export const MAX_GEOMETRY_PAIR_CHECKS = 100_000

/**
 * Maximum scoped parts one simplify preview (or one `simplify-parts` command)
 * may classify. Over the cap the preview fails with the distinct typed
 * `simplify-scope-too-large` inspection error and the command rejects with
 * the same code, so the per-part simplifyModel pass stays bounded.
 */
export const MAX_SIMPLIFY_PREVIEW_PARTS = 512

/**
 * UTF-8 byte budget for the `rows` array of one simplify-preview page. Pages
 * also carry the shared 64-row cap ({@link MAX_INSPECTION_PAGE_ROWS}), so a
 * page is bounded by whichever limit binds first and always holds at least
 * one row. Totals are computed over the full scope on every page.
 */
export const MAX_SIMPLIFY_PAGE_BYTES = 4000

/**
 * Maximum scoped parts one pack preview (or one `pack-parts` command) may
 * classify. Over the cap the preview fails with the distinct typed
 * `pack-scope-too-large` inspection error and the command rejects with the
 * same code, so the per-scope planner pass stays bounded.
 */
export const MAX_PACK_PREVIEW_PARTS = 512

/** Maximum ids echoed per affected list in one pack preview. */
export const MAX_PACK_PREVIEW_IDS = 512

/**
 * Maximum scoped parts one primitive-segments preview (or one
 * `set-primitive-segments` command) may classify. Aligned with
 * {@link MAX_SIMPLIFY_PREVIEW_PARTS}; over the cap the preview fails with
 * the distinct typed `primitive-segments-scope-too-large` inspection
 * error and the command rejects with the same code.
 */
export const MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS = 512

/**
 * UTF-8 byte budget for the `rows` array of one primitive-segments
 * preview page (shared 64-row cap still applies).
 */
export const MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES = 4000

/**
 * Maximum parts one batched simplify-preview or primitive-segments-preview
 * call may classify. Batched traversal (`batched: true`) walks any scope
 * in document order without the 512-part apply cap: each call classifies
 * at most this many parts starting at the cursor offset, returns at most
 * this many rows and fits them to the shared page byte budget. The apply
 * commands keep their own 512-part bounds.
 */
export const MAX_PREVIEW_BATCH_PARTS = 64

/**
 * Maximum rows in each created/removed id list of an opt-in compact edit
 * result ({@link CompactEditBatchResult}). Counts stay exact when a list is
 * capped; {@link CompactEditBatchResult.truncated} flags the cap.
 */
export const MAX_COMPACT_RESULT_IDS_PER_LIST = 64

/**
 * UTF-8 byte budget shared by all id lists of one compact edit result,
 * measured as the serialized JSON of the listed ids. Lists are filled in
 * created-parts, created-groups, created-clips, removed-parts,
 * removed-groups, removed-clips order; exceeding the budget truncates the
 * remaining lists.
 */
export const MAX_COMPACT_RESULT_BYTES = 4000

/**
 * Maximum committed entries retained by the changes-since-revision journal
 * ({@link ChangesInspectionResult}). Older entries are evicted oldest-first;
 * a delta whose start was evicted reports `resyncRequired` instead of a
 * partial id list, so the journal never silently truncates.
 */
export const MAX_CHANGE_JOURNAL_ENTRIES = 128

/**
 * Total UTF-8 byte budget for all retained journal entries, measured as the
 * serialized JSON of each entry's id/paint/key lists. Eviction is
 * oldest-first and may bind before {@link MAX_CHANGE_JOURNAL_ENTRIES}.
 */
export const MAX_CHANGE_JOURNAL_BYTES = 256 * 1024

/**
 * Shared procedural-expansion budgets ({@link MAX_EXPANSION_STEPS_PER_COMMAND},
 * {@link MAX_EXPANSION_FACES_PER_COMMAND},
 * {@link MAX_GENERATED_PARTS_PER_BATCH},
 * {@link MAX_GENERATED_FACES_PER_BATCH},
 * {@link MAX_EXPANSION_WORK_PER_BATCH}), declared in
 * `editBatchDeclarations.ts` beside the other envelope limits and
 * re-exported above. `linear-array` established them; the radial-array,
 * radial-group-array, mirror-group and scatter expansion commands reuse the
 * same constants
 * and preflight path. See the rationale on the declarations companion.
 */

/**
 * Per-entry UTF-8 byte budget for one committed change. A single commit
 * whose entry exceeds this cap cannot be expressed within bounds: the
 * journal drops all retained history at that revision (scope invalidation),
 * so older deltas resync while the current revision stays reachable.
 */
export const MAX_CHANGE_ENTRY_BYTES = 64 * 1024

/**
 * UTF-8 byte budget for the id/paint/key rows of one changes page, measured
 * as serialized ids and rows. Pages also carry the shared 64-row cap
 * ({@link MAX_INSPECTION_PAGE_ROWS}), so a page is bounded by whichever
 * limit binds first and always holds at least one row.
 */
export const MAX_CHANGES_PAGE_BYTES = 4000

/** Stable ids start alphanumeric and then allow `.`, `_` and `-`. */
const STABLE_ID_PATTERN = new RegExp(STABLE_ID_PATTERN_SOURCE)

/** Local axes accepted by `resize-part`. */
export type EditAxis = (typeof EDIT_AXIS_VALUES)[number]
const EDIT_AXES: readonly EditAxis[] = EDIT_AXIS_VALUES

/** Scale one local axis of a part by a positive factor. */
export interface ResizePartCommand {
  type: 'resize-part'
  /** Stable id of an existing part. */
  partId: string
  /** Local axis to scale. */
  axis: EditAxis
  /** Multiplier in the inclusive range MIN_RESIZE_FACTOR..MAX_RESIZE_FACTOR. */
  factor: number
}

/**
 * Paint the existing mapped texture pixels covered by one face.
 *
 * The write is clipped to the face's UV polygon in its texture slot. The
 * face's `baseColor` and every texel outside that polygon are unchanged.
 */
export interface FillFaceCommand {
  type: 'fill-face'
  /** Stable id of an existing face, unique across the whole project. Exactly one of `faceId`/`faceRef`. */
  faceId?: string
  /**
   * Semantic primitive face reference, mutually exclusive with `faceId`:
   * resolves by exact generated suffix membership on the named part at
   * command time (N02), so a part created earlier in the batch — including
   * at a caller-supplied `partId` — can be painted without knowing its
   * generated face ids.
   */
  faceRef?: FaceRef
  /** Integer sRGB paint colour with alpha, each channel 0-255. */
  color: Rgba
}

/** Semantic primitive face reference: a part plus an exact generated face suffix (N02). */
export interface FaceRef {
  /** Exact stored id of the owning part in the working document. */
  partId: string
  /** Exact primitive suffix, e.g. `front` or `side-0` (after `${partId}-face-`). */
  name: string
}

/**
 * Create one primitive from the editor's canonical primitive kinds.
 *
 * The new part receives a deterministic stable id derived from the batch
 * `baseRevision`, the command index and the primitive kind, unless the
 * caller supplies `partId`: an optional stable id that must be unused
 * across parts and groups in the working document (`duplicate-id`), so
 * later commands in the same batch can address the part by that id.
 * `position` is
 * required and is the part's local pivot location; `rotation` defaults to the
 * identity quaternion and `scale` to `{ x: 1, y: 1, z: 1 }`. The optional
 * `name`, `baseColor` and `parentGroupId` create a named, solid-colour part
 * inside an existing group without a follow-up command. Optional `segments`
 * (8, 16 or 32, default 8) refines cylinder, tube and sphere only, and
 * optional `smoothShading` tags their curved faces smooth (caps/rims flat).
 */
export interface AddPartCommand {
  type: 'add-part'
  /** One of PRIMITIVE_KINDS from the editor's Add menu. */
  primitive: PrimitiveKind
  /** Local pivot position in the parent's space. */
  position: Vec3
  /**
   * Optional caller-supplied stable id for the new part, unique across
   * parts and groups; omitted uses the legacy generated id unchanged.
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to a title of the primitive kind. */
  name?: string
  /** Optional solid RGBA base colour for every unmapped face. */
  baseColor?: Rgba
  /**
   * Radial segments for cylinder, tube and sphere only: 8 (default), 16 or
   * 32. Any other value, or any other primitive, is `invalid-segments`.
   */
  segments?: RoundPrimitiveSegments
  /**
   * Smooth-shading opt-in for cylinder, tube and sphere only: walls and
   * the sphere surface smooth, caps and rims flat. Any non-boolean value,
   * or any other primitive, is `invalid-smooth-shading`.
   */
  smoothShading?: boolean
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
}

/**
 * Replace explicitly supplied local transform fields on an existing part.
 * Omitted fields keep their current value. At least one field is required.
 */
export interface TransformPartCommand {
  type: 'transform-part'
  /** Stable id of an existing part. */
  partId: string
  /** Replacement local pivot position. */
  position?: Vec3
  /** Replacement local rotation quaternion. */
  rotation?: Quaternion
  /** Replacement positive local scale. */
  scale?: Vec3
}

/**
 * Create one group at a caller-supplied stable id.
 *
 * The caller chooses `groupId` so later commands in the same batch can use it
 * as a parent. `parentGroupId` omitted or null creates a root group. Omitted
 * transform fields default to a zero pivot and identity rotation and scale.
 */
export interface CreateGroupCommand {
  type: 'create-group'
  /** New stable id, unique across every part and group in the project. */
  groupId: string
  /** Nonblank display name of at most 120 Unicode code points. */
  name: string
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Optional local pivot position; defaults to the origin. */
  position?: Vec3
  /** Optional local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Optional positive local scale; defaults to unit scale. */
  scale?: Vec3
}

/**
 * Attach a part or group to a parent group, or detach it to the root.
 *
 * The new parent-local transform is derived from the existing world transform
 * so the resting placement is preserved. `parentGroupId: null` detaches.
 */
export interface ReparentNodeCommand {
  type: 'reparent-node'
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Exact stored parent group id, or null to detach to the scene root. */
  parentGroupId: string | null
  /**
   * Opt-in motion preservation: convert the moved root's rest transform and
   * its own keys across the static frame change. Requires static old and new
   * ancestor chains and a positive uniform-scale conversion; descendant-local
   * tracks stay untouched. Defaults to the strict legacy move.
   */
  preserveMotion?: boolean
}

/**
 * Replace explicitly supplied parent-local transform fields on an existing
 * group. Omitted fields keep their current value; at least one is required.
 */
export interface TransformGroupCommand {
  type: 'transform-group'
  /** Stable id of an existing group. */
  groupId: string
  /** Replacement local pivot position. */
  position?: Vec3
  /** Replacement local rotation quaternion. */
  rotation?: Quaternion
  /** Replacement positive local scale. */
  scale?: Vec3
}

/**
 * Set one existing node's pose in world coordinates (N07).
 *
 * `position` is the absolute world pivot position (required). `rotation`
 * and `scale` are absolute world components; omitted components keep the
 * node's current world values. The pose is converted into the node's
 * parent space via sceneMath in the working hierarchy (its pivot is
 * preserved); targets no local TRS can represent reject with
 * `transform-not-representable`.
 */
export interface SetWorldTransformCommand {
  type: 'set-world-transform'
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Absolute world pivot position. */
  position: Vec3
  /** Absolute world rotation quaternion; omitted keeps the current world rotation. */
  rotation?: Quaternion
  /** Absolute world scale (each positive); omitted keeps the current world scale. */
  scale?: Vec3
}

/** Rotation frame for the rotate commands (N08): own-frame postmultiply vs world premultiply. */
export type RotateSpace = 'local' | 'world'

/** Shared axis-angle fields of `rotate-group` / `rotate-node` (N08). */
export interface RotateFields {
  /** Finite non-zero rotation axis (normalized by the handler). */
  axis: Vec3
  /** Signed angle in degrees (finite; normalized modulo 360). */
  degrees: number
  /** 'local' (default) postmultiplies in the node frame; 'world' premultiplies about the fixed world pivot. */
  space?: RotateSpace
}

/** Rotate one existing group about its pivot by an axis angle in degrees (N08). */
export interface RotateGroupCommand extends RotateFields {
  type: 'rotate-group'
  /** Stable id of an existing group. */
  groupId: string
}

/** Rotate one existing part or group about its pivot by an axis angle in degrees (N08). */
export interface RotateNodeCommand extends RotateFields {
  type: 'rotate-node'
  /** Exact stored id of an existing part or group. */
  nodeId: string
}

/**
 * Align one signed node axis to a world direction (N09): the shortest
 * world rotation about the node's fixed world pivot taking the node's
 * `axis` direction (its current world direction) onto `target`.
 * Antiparallel targets use the deterministic least-aligned-canonical
 * perpendicular fallback from sceneMath.
 */
export interface AlignAxisCommand {
  type: 'align-axis'
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Node-local signed axis to align (finite, non-zero; normalized). */
  axis: Vec3
  /** Desired world direction for that axis (finite, non-zero; normalized). */
  target: Vec3
}

/**
 * Aim one node's signed forward axis at a world point or another node's
 * pivot (N10 look-at). Position and scale are preserved; the world pivot
 * stays fixed. Exactly one of `target`/`targetNodeId`.
 */
export interface LookAtCommand {
  type: 'look-at'
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Node-local signed forward axis (finite, non-zero, normalized here). */
  forward: Vec3
  /**
   * Node-local signed up axis, perpendicular to `forward`. Defaults to
   * the least-aligned canonical axis to `forward`.
   */
  up?: Vec3
  /** World-space up hint; defaults to the node's current world up direction. */
  worldUp?: Vec3
  /** Absolute world target point. Exactly one of `target`/`targetNodeId`. */
  target?: Vec3
  /** Existing node whose world pivot is the aim target. */
  targetNodeId?: string
}

/**
 * Translate one node along a signed local axis (N11 offset-along-axis).
 * The signed `distance` is in scene units along the normalized local
 * `axis`; the world displacement is the parent-transformed local
 * offset. Rotation, scale and pivot are preserved; zero is a no-op.
 */
export interface OffsetAlongAxisCommand {
  type: 'offset-along-axis'
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Node-local signed axis of movement (finite, non-zero; normalized here). */
  axis: Vec3
  /** Signed distance in scene units along `axis` (finite; negative reverses). */
  distance: number
}

/**
 * Fit a centered primitive part between two world points (N12
 * fit-between): the part pivot lands on the midpoint, its long `axis`
 * aligns to the endpoint direction, and only that dimension scales so
 * the measured extents meet both endpoints.
 */
export interface FitBetweenCommand {
  type: 'fit-between'
  /** Exact stored id of an existing centered part. */
  nodeId: string
  /** Node-local long axis; must align with canonical ±X/±Y/±Z. */
  axis: Vec3
  /** First world endpoint (finite). */
  from: Vec3
  /** Second world endpoint (finite, distinct from `from`). */
  to: Vec3
}

/**
 * Attach one node under a group at a parent-local pivot offset (N13).
 * `offset` is the child pivot position in the new parent frame
 * (default the parent pivot itself). With `preserveWorld` (default),
 * the child keeps its world rotation and scale across the reparent.
 */
export interface AttachToNodeCommand {
  type: 'attach-to-node'
  /** Exact stored id of an existing part or group (the child). */
  nodeId: string
  /** Exact stored id of the existing parent group. */
  parentGroupId: string
  /** Child pivot position in the new parent frame; defaults to the parent node's pivot. */
  offset?: Vec3
  /** Keep world rotation/scale (default true); false keeps local rotation/scale verbatim. */
  preserveWorld?: boolean
}

/**
 * Place a part flush on a face of another part (N14 place-on-face):
 * the part rotates about its pivot so its contact axis aligns
 * anti-parallel to the face world normal, then translates so the
 * measured contact extent sits `gap` above the facet plane.
 */
export interface PlaceOnFaceCommand {
  type: 'place-on-face'
  /** Exact stored id of the existing part to place. */
  nodeId: string
  /** Exact stored face id on another part. Exactly one of `faceId`/`faceRef`. */
  faceId?: string
  /** Semantic face reference on the target part, mutually exclusive with `faceId` (N02). */
  faceRef?: FaceRef
  /**
   * Node-local signed contact axis pointing into the target face.
   * Defaults to the signed canonical axis most anti-aligned with the
   * face world normal.
   */
  axis?: Vec3
  /** Clearance along the face normal (finite, >= 0; default 0 = flush contact). */
  gap?: number
}

/**
 * Distribute ordered nodes' pivots evenly between two world endpoints
 * (N15 distribute-along-axis). The first node lands exactly on `from`
 * and the last exactly on `to`; world rotation/scale are preserved.
 */
export interface DistributeAlongAxisCommand {
  type: 'distribute-along-axis'
  /** Ordered distinct existing part/group ids (2-64). */
  nodeIds: string[]
  /** First world endpoint (finite). */
  from: Vec3
  /** Second world endpoint (finite, distinct from `from`). */
  to: Vec3
}

/**
 * Orbit one node around a chosen world point (N16 rotate-around-point):
 * both pivot position and orientation orbit about `axis` through
 * `center`, preserving the pivot-to-center radius.
 */
export interface RotateAroundPointCommand {
  type: 'rotate-around-point'
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** World rotation axis through `center` (finite, non-zero; normalized here). */
  axis: Vec3
  /** Signed orbit angle in degrees (finite; normalized modulo 360). */
  degrees: number
  /** World hub point (finite). */
  center: Vec3
}

/**
 * Rename an existing part and/or recolour every unmapped face.
 *
 * The stable part id and any animation track references are retained. Mapped
 * faces keep their base colour, UVs, slot, texture record and texture bytes.
 * At least one of `name` or `baseColor` is required.
 */
/**
 * Replace a node's entire bounded extras record (B5); `null` clears it.
 * Top-level `_`-prefixed keys are reserved and rejected.
 */
export interface SetMetadataCommand {
  type: 'set-metadata'
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Replacement extras record, or null to clear. */
  extras: JsonRecord | null
}

/**
 * Attach/replace the explicit spatial contract (A1) on a top-level
 * asset root group, stored as `extras.assetProfile` (version 1).
 */
export interface SetAssetProfileCommand {
  type: 'set-asset-profile'
  /** Exact stored id of an existing top-level group. */
  rootGroupId: string
  /** Document-wide unique stable asset id. */
  assetId: string
  /** Asset family name (nonblank, at most 120 code points). */
  family: string
  units: 'meters'
  up: '+Y'
  forward: '+X' | '-X' | '+Z' | '-Z'
  right: '+X' | '-X' | '+Z' | '-Z'
  /** Finite local-space origin point (root group local space) + label. */
  origin: { position: [number, number, number]; label: string }
}

/**
 * Create one empty socket group (A2) under an existing group, carrying
 * validated `extras.socket`. Unit scale, zero pivot; later edits go
 * through group transforms.
 */
export interface CreateSocketCommand {
  type: 'create-socket'
  /** Exact stored id of an existing parent group. */
  parentGroupId: string
  /** New stable group id, unused across parts and groups. */
  groupId: string
  /** Socket semantic name (also the group display name). */
  name: string
  role: 'mount' | 'ground-contact' | 'hitch' | 'placement'
  /** Parent-local position (finite). */
  position: Vec3
  /** Parent-local rotation quaternion (normalized before storage). */
  rotation: Quaternion
  /** Optional guide span in meters; finite and > 0 when present. */
  spanM?: number
}

/**
 * Mate two authored socket groups by moving one explicit assembly root
 * (2qk.1). The socket frames follow the documented convention in
 * `src/scene/socketFit.ts`: socket local +Y is the mating axis, the two
 * frames mate anti-parallel, `rollDegrees` turns about that normal and
 * `offset` clears in the target socket's local axes. Requires a
 * `fitRevision` returned by the matching `socket-fit` preview.
 */
export interface SnapSocketsCommand {
  type: 'snap-sockets'
  /** Exact stored id of the moving assembly root (part or group). */
  movingRootId: string
  /** Exact stored id of a validated socket group inside the moving assembly. */
  movingSocketId: string
  /** Exact stored id of the target validated socket group. */
  targetSocketId: string
  /**
   * Revision of the matching `socket-fit` query. Must equal `baseRevision`;
   * an older value rejects `stale-preview`, a value ahead rejects
   * `invalid-preview-revision`.
   */
  fitRevision: number
  /** Roll about the moving socket local +Y after mating; default 0. */
  rollDegrees?: number
  /** Clearance translation in target-socket local axes; default zero. */
  offset?: Vec3
}

/**
 * Save one named camera record at a caller-supplied stable id (R06).
 * Pose fields follow the explicit fixed-camera rules: position must
 * differ from target, up (when present) is nonzero and not parallel
 * to the view, and only the lens matching the effective projection
 * may be supplied.
 */
export interface SaveCameraCommand {
  type: 'save-camera'
  /** Stable camera id; must be unused unless `replace` is true. */
  cameraId: string
  /** Nonblank display name of at most 120 code points. Required unless `remove`. */
  name?: string
  /** Absolute camera position (finite). Required unless `remove`. */
  position?: Vec3
  /** Absolute look-at target (finite, differs from position). Required unless `remove`. */
  target?: Vec3
  /** Camera up hint (finite, nonzero, not parallel to the view). */
  up?: Vec3
  /** 'perspective' (default when orthoHeight absent) or 'orthographic'. */
  projection?: 'perspective' | 'orthographic'
  /** Perspective only: vertical FOV, finite and >0 and <180. */
  fovDegrees?: number
  /** Orthographic only: frustum height in world units, finite and >0. */
  orthoHeight?: number
  /** Authored lock (FL8.4); false is the explicit unlock bypass on replace. */
  locked?: boolean
  /** Normalized framing shift in full frame widths/heights (FL8.4). */
  shift?: CameraFramingShift
  /** Manual near clip plane (FL8.4), paired with far: 0 < near < far. */
  near?: number
  /** Manual far clip plane (FL8.4), paired with near: far > near > 0. */
  far?: number
  /** Ride/attachment node id (FL8.11); requires attachmentOffset. */
  attachmentNodeId?: string
  /** Attachment offset in its declared space; finite vec3. */
  attachmentOffset?: Vec3
  /** Attachment offset space: local (default) or world. */
  attachmentSpace?: 'local' | 'world'
  /** Attachment-local orientation offset quaternion (non-zero finite). */
  attachmentRotation?: Quaternion
  /** Aim/target node id (FL8.11); requires aimOffset. */
  aimNodeId?: string
  /** Aim target offset in its declared space; finite vec3. */
  aimOffset?: Vec3
  /** Aim target offset space: local (default) or world. */
  aimSpace?: 'local' | 'world'
  /** Additive authored twist about the aim view direction in degrees. */
  aimRollDegrees?: number
  /**
   * Replace the whole record when cameraId exists instead of rejecting
   * duplicate-id. A projection change that would make an existing clip
   * camera lane incompatible rejects with `camera-projection-incompatible`
   * and `affectedClipIds`; same-projection replacement is allowed.
   */
  replace?: boolean
  /**
   * Remove the named camera (pose/lens fields must be omitted; id must
   * exist). A camera referenced by any clip camera lane or camera cut lane
   * rejects with `camera-in-use` and `affectedClipIds`.
   */
  remove?: boolean
}

/** Coordinate space of authored camera key pose fields (FL8.15). */
export type CameraKeyCoordinateSpace = 'world' | 'binding'

/** One typed full camera pose key for DSL key operations (FL8.15). */
export interface CameraKeyInput {
  /** Nonnegative authored frame within the clip endFrame. */
  frame: number
  /** World-space eye, or binding-space eye when coordinateSpace is binding. */
  eye: Vec3
  /** World-space unit XYZW orientation, or binding-space when binding. */
  rotation: Quaternion
  /** Focus distance along local forward (-Z); finite and > 0. */
  focus: number
  /** Perspective vertical FOV; required for perspective cameras. */
  fovDegrees?: number
  /** Orthographic frustum height; required for orthographic cameras. */
  orthoHeight?: number
  /** Normalized framing shift, omitted when unshifted. */
  shift?: CameraFramingShift
  /** Outgoing hold frames (default 0). */
  hold?: number
  /** Outgoing easing (default linear). */
  easing?: 'linear' | 'eased'
}

/** `set-camera-key`: upsert one typed camera pose key on a clip camera lane. */
export interface SetCameraKeyCommand extends CameraKeyInput {
  type: 'set-camera-key'
  /** Exact stored saved-camera id. */
  cameraId: string
  /** Exact stored clip id. */
  clipId: string
  /** Authored coordinate space: world (default) or binding. */
  coordinateSpace?: CameraKeyCoordinateSpace
}

/** `replace-camera-keys`: explicit key batch for one inclusive frame range. */
export interface ReplaceCameraKeysCommand {
  type: 'replace-camera-keys'
  cameraId: string
  clipId: string
  coordinateSpace?: CameraKeyCoordinateSpace
  startFrame: number
  endFrame: number
  /** Explicit 1-256 full keys with distinct frames inside the range. */
  keys: CameraKeyInput[]
}

/** `move-camera-key`: move one existing camera key frame. */
export interface MoveCameraKeyCommand {
  type: 'move-camera-key'
  cameraId: string
  clipId: string
  fromFrame: number
  toFrame: number
}

/** `delete-camera-key`: delete one existing camera key frame. */
export interface DeleteCameraKeyCommand {
  type: 'delete-camera-key'
  cameraId: string
  clipId: string
  frame: number
}

/** `bind-camera`: bind a saved camera to ride/aim nodes (FL8.15). */
export interface BindCameraCommand {
  type: 'bind-camera'
  cameraId: string
  attachmentNodeId?: string
  attachmentOffset?: Vec3
  attachmentSpace?: 'local' | 'world'
  aimNodeId?: string
  aimOffset?: Vec3
  aimSpace?: 'local' | 'world'
  aimRollDegrees?: number
  clipId?: string
  frame?: number
}

/** `detach-camera`: bake a bound camera back to world-space record/keys. */
export interface DetachCameraCommand {
  type: 'detach-camera'
  cameraId: string
  clipId?: string
  frame?: number
}

/**
 * Receipt describing one applied camera key/binding operation (FL8.15).
 * Returned on successful apply/preflight replies only for batches that
 * actually changed camera data; always names the camera, clip, selected key
 * frames and coordinate space.
 */
export interface CameraEditReceipt {
  type:
    | 'set-camera-key'
    | 'replace-camera-keys'
    | 'move-camera-key'
    | 'delete-camera-key'
    | 'bind-camera'
    | 'detach-camera'
  cameraId: string
  clipId: string | null
  /** Affected/selected key frames in ascending order (empty for binding ops). */
  keySelection: number[]
  /** Coordinate space of authored key coordinates (world or binding). */
  coordinateSpace: CameraKeyCoordinateSpace
  attachmentSpace?: 'local' | 'world'
  aimSpace?: 'local' | 'world'
}

/**
 * Patch project presentation defaults (R12): omitted fields preserve,
 * explicit null clears that field to its legacy default. At least one
 * field must be present.
 */
export interface SetPresentationCommand {
  type: 'set-presentation'
  /** Opaque [r,g,b] clear color or 'transparent'; null clears to legacy transparent. */
  background?: readonly [number, number, number] | 'transparent' | null
  /** Dithered lighting; null clears to the legacy default (true). */
  ditheredLighting?: boolean | null
  /** Antialiasing; null clears to the legacy default (true). */
  antialias?: boolean | null
  /** Low-poly edge outlines; null clears to the legacy default (false). */
  outlines?: boolean | null
  /** Optional glow for bright surfaces in physical renders (M10); null clears to legacy off. */
  glow?: boolean | null
  /** Ambient light (M08); null clears to the legacy ambient floor. */
  ambient?: AmbientPresentationLight | null
  /** Directional light (M08); null clears to the legacy fixed key light. */
  directional?: DirectionalPresentationLight | null
  /** Complete grain profile (M02); null clears to legacy shading, never forces ditheredLighting. */
  grain?: GrainRecord | null
  /** Direction basis (M02): 'camera' requires candidate directional, 'world'/null canonicalize to absent. */
  directionSpace?: 'world' | 'camera' | null
  /** Bounded point lights (M09), at most 8; the array replaces the whole set, null clears all. */
  pointLights?: PointLightRecord[] | null
  /** Startup (default) named camera id (R08); planner requires an existing record. Null clears to legacy startup. */
  defaultCameraId?: string | null
  /** Explicit output named camera id (FL8.4); planner requires an existing record. Null clears. */
  outputCameraId?: string | null
}

export interface SetPartCommand {
  type: 'set-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Replacement nonblank display name of at most 120 code points. */
  name?: string
  /** Replacement sRGB base colour for unmapped faces only. */
  baseColor?: Rgba
}

/**
 * Apply one transactional property patch to a filtered, bounded part scope
 * (aff.4). The scope resolves in document order before any mutation; a
 * required `previewRevision` pins the matching `bulk-edit-preview` query.
 *
 * Semantics reuse the single-target commands: `name`/`baseColor` follow
 * `set-part`, `materialId` follows `assign-material` on every face of each
 * matched part, and translation/rotation/scale apply one `transform-parts`
 * world delta about the resolved set centre.
 */
export interface BulkEditPartsCommand {
  type: 'bulk-edit-parts'
  /** Bounded explicit list XOR group scope, plus an optional name filter. */
  scope: BulkPartScope
  /** Revision of the matching `bulk-edit-preview` query; equals baseRevision. */
  previewRevision: number
  /** Replacement nonblank display name applied to every matched part. */
  name?: string
  /** Replacement sRGB base colour for unmapped faces of every matched part. */
  baseColor?: Rgba
  /** Named material assigned to every face of every matched part. */
  materialId?: string
  /** Optional shared world translation delta about the set centre. */
  translation?: Vec3
  /** Optional shared world XYZW rotation delta about the set centre. */
  rotation?: Quaternion
  /** Optional shared positive world scale about the set centre. */
  scale?: Vec3
}

/**
 * Move an existing part's saved pivot (in the part's local space) while
 * preserving its resting world pose.
 *
 * The planner compensates the parent-local `position` so the part and its
 * descendants keep the same world placement, geometry, rotation and scale.
 * A part that already owns animation keys is rejected because those keys
 * describe motion around the old hinge. Send `set-pivot` before `set-key` in
 * a mixed batch.
 */
export interface SetPivotCommand {
  type: 'set-pivot'
  /** Exact stored id of an existing part. */
  partId: string
  /** Replacement node-local pivot with finite components. */
  pivot: Vec3
}

/** Remove one part and every reference that only it owned. */
export interface DeletePartCommand {
  type: 'delete-part'
  /** Exact stored id of an existing part. Groups are rejected. */
  partId: string
}

/**
 * Remove one group, empty-only by default or with an explicit subtree.
 *
 * Empty-only by default: a group with direct children, authored animation
 * keys, Shared Rig membership or a linked-instance mapping is refused before
 * any change so references are never silently orphaned. `subtree: true`
 * removes nested groups and parts plus their tracks, but still refuses a
 * subtree containing Shared Rig controls or linked-instance nodes and any
 * locked descendant. Subtree mode requires `previewRevision` returned by a
 * `delete-group-preview` query at the current revision.
 */
export interface DeleteGroupCommand {
  type: 'delete-group'
  /** Exact stored id of an existing group. Parts are rejected. */
  groupId: string
  /** Remove the whole subtree instead of enforcing the empty-only guard. */
  subtree?: boolean
  /**
   * Revision of the matching `delete-group-preview` query. Required when
   * `subtree` is true; must equal `baseRevision`.
   */
  previewRevision?: number
}

/**
 * Duplicate one part, optionally mirrored across a parent-origin axis plane.
 *
 * The caller chooses `newPartId` so later commands in the same batch can use
 * the copy. The source keeps its ids, texture bytes and animation tracks; the
 * copy gets fresh part, vertex, face and texture ids and starts with no
 * animation tracks.
 */
export interface DuplicatePartCommand {
  type: 'duplicate-part'
  /** Exact stored id of an existing part. Groups are rejected. */
  partId: string
  /** New stable part id, unique across parts and groups. */
  newPartId: string
  /** Optional nonblank display name of at most 120 code points. */
  name?: string
  /** Optional mirror plane axis through the parent origin. */
  mirrorAxis?: EditAxis
}

/** Raster shape kinds accepted by `draw-face-shape`. */
export type DrawFaceShapeKind = (typeof DRAW_FACE_SHAPE_KIND_VALUES)[number]
const DRAW_FACE_SHAPE_KINDS: readonly DrawFaceShapeKind[] =
  DRAW_FACE_SHAPE_KIND_VALUES

/** Coordinate space for `draw-face-shape` endpoints. */
export type EditCoordinateSpace = (typeof EDIT_COORDINATE_SPACE_VALUES)[number]
const EDIT_COORDINATE_SPACES: readonly EditCoordinateSpace[] =
  EDIT_COORDINATE_SPACE_VALUES

/** One `draw-face-shape` endpoint carrying exactly x and y. */
export interface EditPoint {
  x: number
  y: number
}

/**
 * Append an empty animation clip.
 *
 * The caller chooses a fresh stable `clipId` so later commands in the same
 * batch can reference it. `endFrame` defaults to 24 and `loop` to false.
 */
export interface CreateClipCommand {
  type: 'create-clip'
  /** New stable clip id, unique within the project. */
  clipId: string
  /** Nonblank display name of at most 120 Unicode code points. */
  name: string
  /** Positive final frame; defaults to DEFAULT_CLIP_END_FRAME. */
  endFrame?: number
  /** Playback loop flag; defaults to DEFAULT_CLIP_LOOP. */
  loop?: boolean
}

/** Replace metadata on an existing clip; omitted fields keep their value. */
export interface UpdateClipCommand {
  type: 'update-clip'
  capturePoseId?: string
  poseName?: string
  poseFrame?: number
  /** Exact stored clip id from inspection. */
  clipId: string
  /** Replacement display name. */
  name?: string
  /** Replacement positive final frame. */
  endFrame?: number
  /** Replacement playback loop flag. */
  loop?: boolean
}

/** Remove an existing clip and all of its tracks. */
export interface DeleteClipCommand {
  type: 'delete-clip'
  /** Exact stored clip id from inspection. */
  clipId: string
}

/** Repeat selected source tracks into a freshly-created looping clip. */
export interface RepeatNodeTracksCommand {
  type: 'repeat-node-tracks'
  sourceClipId: string
  clipId: string
  cycles: number
  nodeIds: string[]
}

/**
 * Upsert one absolute pose key at an authored frame.
 *
 * `position` is the absolute parent-space pivot location, `rotation` is the
 * absolute parent-local XYZW quaternion, normalized before storage, and
 * `scale` is the absolute local scale. An omitted `scale` keeps the target
 * node's rest scale under the absolute-pose rule, preserving the meaning of
 * clips authored before scale was animatable.
 */
export interface SetKeyCommand {
  type: 'set-key'
  /** Exact stored clip id from inspection. */
  clipId: string
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Nonnegative authored frame within the clip's endFrame. */
  frame: number
  position: Vec3
  rotation: Quaternion
  /**
   * Optional absolute local scale with finite components. Omitted means the
   * target node's rest scale. Authored components may be any finite number,
   * matching the animation document model.
   */
  scale?: Vec3
}

/** Move an existing key to another frame without changing its pose. */
export interface MoveKeyCommand {
  type: 'move-key'
  clipId: string
  nodeId: string
  /** Existing source frame. */
  fromFrame: number
  /** Nonnegative destination frame within the clip. */
  toFrame: number
}

/** Remove one authored pose key. */
export interface DeleteKeyCommand {
  type: 'delete-key'
  clipId: string
  nodeId: string
  /** Existing authored frame. */
  frame: number
}

/**
 * Bake a signed procedural spin into ordinary pose keys.
 *
 * The rest pose is the node's CURRENT local position and rotation in the
 * working document at apply time (sequential batch semantics). The key at
 * frame `f` stores the rest position verbatim and rotation
 * `axisQuat(axis, angleDeg) * restRotation` (premultiply, as radial-array),
 * where `angleDeg = phaseDegrees + 360 * turns * (f - startFrame) /
 * (endFrame - startFrame)`. Keys carry no scale, so the rest scale is
 * preserved. Sampling caps each step at `MAX_ROTATION_STEP_DEGREES` (90) so
 * shortest-arc interpolation follows the intended signed direction through
 * full turns; exact start/end keys are always baked. Existing keys inside
 * `[startFrame, endFrame]` on the (clip, node) track reject by default;
 * `onConflict: 'overwrite'` replaces only those in-range keys. Integer
 * turns close the loop as rotations (endpoint equals the start rotation up
 * to quaternion sign); fractional turns end elsewhere.
 */
export interface AnimateRotationCommand {
  type: 'animate-rotation'
  /** Exact stored clip id from inspection. */
  clipId: string
  /** Exact stored id of an existing part or group. */
  nodeId: string
  /** Local axis the spin rotates about. */
  axis: EditAxis
  /** Signed turns over the range; may be fractional, never zero. */
  turns: number
  /** Nonnegative first baked frame. */
  startFrame: number
  /** Last baked frame, greater than startFrame and within the clip. */
  endFrame: number
  /** Starting angle offset in degrees; defaults to 0. */
  phaseDegrees?: number
  /**
   * Policy for existing in-range keys: 'reject' (default) fails the batch,
   * 'overwrite' replaces only the in-range keys.
   */
  onConflict?: 'reject' | 'overwrite'
}

/**
 * Fields shared by the multi-target motion commands (`animate-orbit`,
 * `animate-oscillate`, `animate-pulse`).
 *
 * All motion is in each target's parent-local space. Target `i` (list order)
 * uses phase `phaseCycles + i * staggerCycles` (in cycles); progress is
 * `p(f) = (f - startFrame) / (endFrame - startFrame)`. The rest pose is the
 * node's current local position/rotation/scale in the working document at
 * apply time (sequential batch semantics). Existing in-range keys on ANY
 * target track reject the whole batch by default; `'overwrite'` replaces
 * only the in-range keys per target. Animation authoring bypasses the part
 * lock policy, exactly like `set-key` / `animate-rotation`.
 */
interface AnimateMotionFields {
  /** Exact stored clip id from inspection. */
  clipId: string
  /** 1-64 distinct stored ids of existing parts or groups, in phase order. */
  nodeIds: string[]
  /** Signed cycles over the range; may be fractional, never zero. */
  cycles: number
  /** Nonnegative first baked frame. */
  startFrame: number
  /** Last baked frame, greater than startFrame and within the clip. */
  endFrame: number
  /** Base phase in cycles; defaults to 0. */
  phaseCycles?: number
  /** Per-target phase increment in cycles; defaults to 0. */
  staggerCycles?: number
  /**
   * Policy for existing in-range keys on any target: 'reject' (default)
   * fails the whole batch untouched, 'overwrite' replaces only the
   * in-range keys per target.
   */
  onConflict?: 'reject' | 'overwrite'
}

/**
 * Bake pivot orbits into ordinary pose keys for one or more nodes.
 *
 * With `theta = 360 * (cycles * p + phase_i)` degrees, the key at frame `f`
 * stores `pivot + R_axis(theta) * (restPosition - pivot)` and, when
 * `alignRotation` is true (the default), rotation
 * `axisQuat(axis, theta) * restRotation`; otherwise the rest rotation
 * verbatim. Keys carry no scale. Sampling reuses the `animate-rotation`
 * baker (`ceil(|360 * cycles| / 90)` steps). Integer cycles close the loop
 * for any phase; fractional cycles end elsewhere.
 */
export interface AnimateOrbitCommand extends AnimateMotionFields {
  type: 'animate-orbit'
  /** Local axis the orbit rotates about. */
  axis: EditAxis
  /** Parent-local pivot the rest position orbits around. */
  pivot: Vec3
  /** Rotate with the orbit (premultiply); defaults to true. */
  alignRotation?: boolean
}

/**
 * Bake a positional sine oscillation into ordinary pose keys.
 *
 * The direction is normalized at apply time (zero rejects). The key at
 * frame `f` stores `restPosition + dirHat * amplitude *
 * sin(2*pi*(cycles*p + phase_i))` and the rest rotation verbatim; no scale
 * is stored. Zero amplitude legally bakes the rest pose at every key.
 * Sampling uses `SAMPLES_PER_CYCLE` (16) samples per cycle.
 */
export interface AnimateOscillateCommand extends AnimateMotionFields {
  type: 'animate-oscillate'
  rotationWave?: boolean
  frameStep?: number
  endAmplitude?: number
  /** Oscillation direction (normalized at apply time); must be nonzero. */
  direction: Vec3
  /** Peak offset in metres; finite and >= 0. */
  amplitude: number
}

/**
 * Bake a scale pulse into ordinary pose keys.
 *
 * The key at frame `f` stores scale `restScale * (1 + amplitude *
 * sin(2*pi*(cycles*p + phase_i)))` on every axis (stored on the key as
 * `PoseKey.scale`) and the rest position/rotation verbatim. `amplitude`
 * must lie in [0, 1) so the factor stays strictly positive. Playback and
 * GLB export resolve a key without scale to the node rest scale and
 * interpolate scale linearly between neighbouring keys, so pulse tracks
 * compose with older bare keys. Sampling uses `SAMPLES_PER_CYCLE` (16).
 */
export interface AnimatePulseCommand extends AnimateMotionFields {
  type: 'animate-pulse'
  /** Relative scale amplitude in [0, 1); values >= 1 reject. */
  amplitude: number
}

/** Allocate the shared atlas slot for one face using its base colour. */
export interface MakeFacePaintableCommand {
  type: 'make-face-paintable'
  /** Exact stored id of a globally unique face. Exactly one of `faceId`/`faceRef`. */
  faceId?: string
  /** Semantic primitive face reference, mutually exclusive with `faceId` (N02). */
  faceRef?: FaceRef
}

/**
 * Rasterize a line, rectangle outline, filled rectangle or filled ellipse into
 * one face's paint window.
 *
 * Endpoints are inclusive texel indices in image space by default, or finite
 * 0..1 face-relative coordinates when `space` is `face`.
 */
export interface DrawFaceShapeCommand {
  type: 'draw-face-shape'
  /** Exact stored id of a globally unique face. Exactly one of `faceId`/`faceRef`. */
  faceId?: string
  /** Semantic primitive face reference, mutually exclusive with `faceId` (N02/N03). */
  faceRef?: FaceRef
  /** Line, one-texel outline or filled shape. */
  kind: DrawFaceShapeKind
  start: EditPoint
  end: EditPoint
  /** Integer sRGB paint colour with alpha, each channel 0-255. */
  color: Rgba
  /** Endpoint space; defaults to image. */
  space?: EditCoordinateSpace
}

/** One ordered primitive inside a `draw-face-shapes` batch (P01). */
export interface DrawFaceShapeEntry {
  /** Line, one-texel outline or filled shape. */
  kind: DrawFaceShapeKind
  start: EditPoint
  end: EditPoint
  /** Integer sRGB paint colour with alpha, each channel 0-255. */
  color: Rgba
  /** Endpoint space; defaults to image. */
  space?: EditCoordinateSpace
}

/**
 * Paint 1..256 ordered draw primitives onto one face in a single command
 * (P01), reusing the `draw-face-shape` rasterizer and clipping. Later
 * shapes overdraw earlier ones. Count, endpoints and the candidate-texel
 * budget preflight before any texel is written, so a failing shape
 * discards the whole command (indexed issue paths per shape).
 */
export interface DrawFaceShapesCommand {
  type: 'draw-face-shapes'
  /** Exact stored id of a globally unique face. Exactly one of `faceId`/`faceRef`. */
  faceId?: string
  /** Semantic primitive face reference, mutually exclusive with `faceId`. */
  faceRef?: FaceRef
  /** Ordered shapes, at least one and at most MAX_DRAW_FACE_SHAPES. */
  shapes: DrawFaceShapeEntry[]
}

/** Scope kinds accepted by `generate-height-from-paint` (7t3.8). */
export type HeightSeedScopeKind = (typeof HEIGHT_SEED_SCOPE_VALUES)[number]
const HEIGHT_SEED_SCOPES: readonly HeightSeedScopeKind[] =
  HEIGHT_SEED_SCOPE_VALUES

/** Integer texel rect for a `generate-height-from-paint` rect scope. */
export interface HeightSeedRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Seed editable height from a page's colour paint (7t3.8).
 *
 * Deterministic luminance snapshot (shared with the Paint UI seed):
 * `face` scope requires `faceId` and forbids `rect`; `rect` scope
 * requires `rect` and forbids `faceId`; `page` forbids both. Existing
 * height outside the scope is retained; a prior imported PNG layer is
 * replaced entirely. The in-scope texel count is bounded by
 * MAX_RELIEF_TEXELS_PER_COMMAND at planning.
 */
export interface GenerateHeightFromPaintCommand {
  type: 'generate-height-from-paint'
  /** Exact stored paint page id from the relief-pages inspection query. */
  textureId: string
  /** Which texels are seeded: whole page, one face coverage, or a rect. */
  scope: HeightSeedScopeKind
  /** Required for scope `face`; must already use this texture. */
  faceId?: string
  /** Required for scope `rect`; clipped to the page. */
  rect?: HeightSeedRect
  /** Seed 255-luminance instead of luminance; defaults to false. */
  invert?: boolean
  /** Optional finite strength in [0, 4] applied after seeding. */
  strength?: number
}

/**
 * Rasterize one bounded grayscale height shape onto a mapped face
 * (7t3.8): the height analogue of `draw-face-shape`. Endpoints are
 * inclusive texel indices in image space by default, or finite 0..1
 * face-relative coordinates when `space` is `face`. A page without a
 * surface layer gains a neutral height layer; a page carrying an
 * imported PNG layer rejects. Candidate visits are bounded by
 * MAX_RELIEF_TEXELS_PER_COMMAND at planning.
 */
export interface DrawHeightShapeCommand {
  type: 'draw-height-shape'
  /** Exact stored id of a globally unique face. Exactly one of `faceId`/`faceRef`. */
  faceId?: string
  /** Semantic primitive face reference, mutually exclusive with `faceId`. */
  faceRef?: FaceRef
  /** Line, one-texel outline or filled shape. */
  kind: DrawFaceShapeKind
  start: EditPoint
  end: EditPoint
  /** Grayscale height 0-255 written per painted texel (128 = neutral). */
  value: number
  /** Endpoint space; defaults to image. */
  space?: EditCoordinateSpace
}

/** Set one page relief layer strength (finite, 0-4) without touching bytes. */
export interface SetReliefStrengthCommand {
  type: 'set-relief-strength'
  /** Exact stored paint page id carrying a relief layer. */
  textureId: string
  /** Finite strength in [0, 4]; zero flattens without erasing the source. */
  strength: number
}

/** Enable or disable one page relief layer without touching its bytes. */
export interface SetReliefEnabledCommand {
  type: 'set-relief-enabled'
  /** Exact stored paint page id carrying a relief layer. */
  textureId: string
  /** True activates the layer; false keeps bytes but renders flat. */
  enabled: boolean
}

/** Remove one page relief layer entirely (no-op when absent). */
export interface RemoveReliefCommand {
  type: 'remove-relief'
  /** Exact stored paint page id whose relief layer is removed. */
  textureId: string
}

/** Pattern kinds accepted by `paint-pattern`. */
export type PaintPatternKind = (typeof PAINT_PATTERN_VALUES)[number]
const PAINT_PATTERN_KINDS: readonly PaintPatternKind[] = PAINT_PATTERN_VALUES

/** Slat axes accepted by the vent/grille patterns (P04). */
export type PaintSlatAxis = (typeof PAINT_SLAT_AXIS_VALUES)[number]
const PAINT_SLAT_AXES: readonly PaintSlatAxis[] = PAINT_SLAT_AXIS_VALUES

/**
 * Paint a named pattern onto mapped faces in one atomic command (P02).
 * Exactly one target mode is supplied: an explicit face (`faceId` XOR
 * `faceRef`) or a bounded `selector` resolving to at most 64 faces.
 * `window-grid` fills the even-parity (shifted by `phase`) cells of a
 * `columns` x `rows` grid centred in each face with `color`; alternating
 * cells keep their texels. Every resolved face must be mapped and
 * unlocked — anything else aborts the command before any write.
 */
export interface PaintPatternCommand {
  type: 'paint-pattern'
  /** Exact stored id of a globally unique face. Mutually exclusive with faceRef/selector. */
  faceId?: string
  /** Semantic primitive face reference. Mutually exclusive with faceId/selector. */
  faceRef?: FaceRef
  /** Bounded existing face selector. Mutually exclusive with faceId/faceRef. */
  selector?: FaceSelector
  /** Pattern kind; only `window-grid` exists in this slice. */
  pattern: PaintPatternKind
  /** Integer sRGB pane colour with alpha, each channel 0-255. */
  color: Rgba
  /** Grid columns across the face, 1..64. Defaults to 2. */
  columns?: number
  /** Grid rows down the face, 1..64. Defaults to `columns`. */
  rows?: number
  /** Parity phase 0 or 1: which alternating cells are filled. Defaults to 0. */
  phase?: number
  /** Slat period in texels for vent/grille, 1..1024. Defaults to 16. */
  pitch?: number
  /** Slat band direction for vent/grille. Defaults to horizontal. */
  axis?: PaintSlatAxis
  /** Vent/grille only: paint a frame along the paint bounds. Defaults to false. */
  border?: boolean
  /** Vent/grille only: paint the perpendicular cross grid. Defaults to true for grille, false for vent. */
  cross?: boolean
  /** Hazard-bands/dotted-lights only: band width / dot diameter in texels, 1..pitch. Defaults to ceil(pitch/2). */
  width?: number
}

/**
 * Generate seeded industrial panel patches on mapped faces (P03).
 * Exactly one target mode: an explicit face (`faceId` XOR `faceRef`) or
 * a bounded `selector` resolving to at most 64 faces. The paint bounds
 * are partitioned into a `pitch`-texel grid traversed row-major; each
 * cell draws once from a face-specific mulberry32 stream (seeded from
 * `seed` and the face id) and becomes a panel under `density`, taking
 * `palette` colours cyclically in traversal order. Deterministic:
 * equal seed and input yield equal slot bytes everywhere.
 */
export interface IndustrialPanelsCommand {
  type: 'industrial-panels'
  /** Exact stored id of a globally unique face. Mutually exclusive with faceRef/selector. */
  faceId?: string
  /** Semantic primitive face reference. Mutually exclusive with faceId/selector. */
  faceRef?: FaceRef
  /** Bounded existing face selector. Mutually exclusive with faceId/faceRef. */
  selector?: FaceSelector
  /** Unsigned 32-bit mulberry32 seed, 0..4294967295. */
  seed: number
  /** Normalized panel probability per grid cell, finite in [0, 1]. */
  density: number
  /** Ordered palette colours, 2..32 entries, taken cyclically per panel. */
  palette: Rgba[]
  /** Texel-grid pitch (panel cell size), 1..1024 texels. Defaults to 16. */
  pitch?: number
  /** Optional seam colour: one-texel lines along panel cell edges, painted after panels (P06). */
  seamColor?: Rgba
  /** Optional seeded edge-wear (chip) colour on panel perimeters only (P06). */
  wearColor?: Rgba
  /** Chip probability per perimeter texel, finite in [0, 1]; requires wearColor. Defaults to 0.25. */
  wearDensity?: number
  /** Subtle seeded per-panel tone variation in [0, 1]; omitted/0 keeps palette exact (P06). */
  toneVariation?: number
}

/**
 * Move an existing group's saved pivot (in the group's local space) while
 * preserving its resting world pose, mirroring `set-pivot` for parts.
 *
 * The planner compensates the parent-local `position` so the group and its
 * descendants keep the same world placement, geometry, rotation and scale.
 * A group that already owns animation keys is rejected because those keys
 * describe motion around the old hinge. Send `set-group-pivot` before
 * `set-key` in a mixed batch.
 */
export interface SetGroupPivotCommand {
  type: 'set-group-pivot'
  /** Exact stored id of an existing group. */
  groupId: string
  /** Replacement node-local pivot with finite components. */
  pivot: Vec3
}

/**
 * Capture an existing top-level group and its current nested groups as the
 * project Shared Rig, using the editor's naming and rest-layout rules.
 *
 * Repeating the same root and namespace over an identical layout is a
 * no-op. Replacing a differing declaration requires explicit
 * `replace: true` together with a distinct `exportNamespace`.
 */
export interface CaptureSharedRigCommand {
  type: 'capture-shared-rig'
  /** Exact stored id of an existing top-level group. */
  rootGroupId: string
  /** Export namespace matching the editor shared-rig name grammar. */
  exportNamespace: string
  /** Explicit replacement intent; kept a real boolean when present. */
  replace?: boolean
}

/** Remove the Shared Rig declaration only; absent is a no-op. */
export interface ClearSharedRigCommand {
  type: 'clear-shared-rig'
}

/** One explicit skin row for `bind-skin`. */
export interface SkinRowInput {
  vertexId: string
  influences: Array<{ bindingName: string; weight: number }>
}

/** Bind/rebind one part with explicit rows (rig adopt with adoptFamilyRevision). */
export interface BindSkinCommand {
  type: 'bind-skin'
  partId: string
  rows: SkinRowInput[]
  adoptFamilyRevision?: boolean
}

/** Scoped W1 weight authoring on one part. */
export interface SetSkinWeightsCommand {
  type: 'set-skin-weights'
  partId: string
  operationId: string
  mode: 'rigid' | 'two-joint' | 'envelope'
  bindingName?: string
  bindingA?: string
  bindingB?: string
  weightA?: number
  radius?: number
  vertexIds?: string[]
  lockedVertexIds?: string[]
}

/** Bind a recipe-owned procedural loft part from its persisted cross sections (W2). */
export interface BindProceduralChainCommand {
  type: 'bind-procedural-chain'
  partId: string
}

/** Transfer weights from a skinned source to a fitted target (W3). */
export interface TransferWeightsCommand {
  type: 'transfer-weights'
  sourcePartId: string
  targetPartId: string
  maxDistance: number
  minNormalDot: number
  targetVertexIds?: string[]
  sourceVertexIds?: string[]
  sourceFaceIds?: string[]
  sourceBindings?: string[]
  allowedBindings?: string[]
  adoptFamilyRevision?: boolean
}

/** Rigid component swap into a rig slot from a same-document source root (R5). */
export interface ReplaceComponentCommand {
  type: 'replace-component'
  slotId: string
  sourceRootId: string
  sourceId?: string
  sourceRevision?: number
  expectedSourceRevision?: number
  rollDegrees?: number
  offset?: Vec3
  prefix?: string
}

/** Weighted module exchange from a same-document donor root (M1). */
export interface ExchangeWeightedModuleCommand {
  type: 'exchange-weighted-module'
  slotId: string
  sourceRootId: string
  componentId?: string
  sourceRevision?: number
  expectedSourceRevision?: number
  prefix?: string
}

/**
 * Copy each open track's resolved frame-zero pose to the clip end frame
 * through the editor's loop-closing operation. The clip must loop in the
 * working document; already-closed and empty looping clips are no-ops.
 */
export interface CloseLoopCommand {
  type: 'close-loop'
  /** Exact stored clip id from inspection. */
  clipId: string
}

/**
 * Resize one part edge symmetrically about its saved midpoint.
 *
 * Both endpoints move along the edge direction in part-local units; face
 * loops, UVs, paint bytes and the part transform are untouched. The edge is
 * named by its two endpoint vertex ids instead of a selection, so callers
 * discover the pair through the part-topology edges query. Resizing to the
 * current length is a no-op.
 */
export interface SetEdgeLengthCommand {
  type: 'set-edge-length'
  /** Exact stored id of an existing part. */
  partId: string
  /** Exactly two distinct vertex ids on the part forming one edge. */
  vertexIds: [string, string]
  /** Positive part-local length both endpoints move symmetrically to. */
  length: number
}

/**
 * Translate selected vertices of one part by one shared part-local delta.
 *
 * Runs through the editor's `translateVertices` kernel: a vertex shared by
 * many faces moves once, and face loops, UVs, shading flags, paint and the
 * part transform are untouched. The delta is in part-local mesh space, so
 * parent transforms never change the local result. A zero delta is a no-op
 * after target validation. Discover vertex ids through the part-topology
 * vertices query.
 */
export interface MoveVerticesCommand {
  type: 'move-vertices'
  /** Exact stored id of an existing part. */
  partId: string
  /** One to MAX_MOVE_VERTICES distinct vertex ids, all on the part. */
  vertexIds: string[]
  /** Finite part-local offset added to every selected vertex position. */
  delta: Vec3
}

/**
 * Seeded per-vertex jitter in stored mesh order (G01): each unpinned
 * vertex draws x, y, z from a mulberry32 stream seeded by `seed` and
 * moves by (2u-1) * amplitudes[axis] (part-local units). Pinned vertices
 * stay fixed and consume no draws.
 */
export interface RandomizeVerticesCommand {
  type: 'randomize-vertices'
  /** Exact stored id of an existing part. */
  partId: string
  /** Unsigned 32-bit mulberry32 seed, 0..4294967295. */
  seed: number
  /** Per-axis displacement bound in part-local units, finite and >= 0. */
  amplitudes: Vec3
  /** Optional distinct vertex ids on the part that stay exactly fixed. */
  pinnedVertexIds?: string[]
}

/**
 * One profile-form taper knot (M01): normalized axial position and a
 * strictly positive transverse scale pair in S02 (u, v) order for the
 * command axis, with optional Bézier control pairs.
 */
export interface TaperProfileKnotCommand {
  t: number
  scale: [number, number]
  in?: [number, number]
  out?: [number, number]
}

/** Shared falloff region gating the profile-form taper (M01). */
export interface TaperRegionCommand {
  axis: EditAxis
  min: number
  max: number
  falloff?: number
}

/** D02 interpolation modes accepted by the taper profile form (M01). */
export type TaperPartInterpolationMode =
  (typeof TAPER_PART_INTERPOLATION_VALUES)[number]

/**
 * Taper one part along an axis, in exactly one of two forms. Legacy
 * form (G02): `startFactor`/`endFactor` interpolate one transverse
 * scale linearly over normalized axial position. Profile form (M01):
 * `profile` knots carry independent transverse scale pairs (S02
 * (u, v) order for `axis`) under a D02 `interpolation` (default
 * linear), optionally gated by a shared falloff `region`; a profile
 * peaking inside the interval bulges the part. Scales apply about the
 * transverse bounds centres. Axial coordinates, topology, face ids
 * and UVs are retained; only transverse positions change.
 */
export interface TaperPartCommand {
  type: 'taper-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Axial direction (part-local). */
  axis: EditAxis
  /** Legacy form: positive transverse scale at the minimum axial extreme. */
  startFactor?: number
  /** Legacy form: positive transverse scale at the maximum axial extreme. */
  endFactor?: number
  /** Profile form (M01): 2-64 scale knots including t=0 and t=1. */
  profile?: TaperProfileKnotCommand[]
  /** Profile form only: D02 interpolation; defaults to linear. */
  interpolation?: TaperPartInterpolationMode
  /** Profile form only: shared falloff region; omission is full weight. */
  region?: TaperRegionCommand
}

/**
 * Bend one part along a circular arc (G03): the longitudinal `axis`
 * becomes an arc centred on the bounds midpoint (radius = axial
 * extent / |angle|), `transverseAxis` becomes radial offset, and the
 * third axis is unchanged. Topology, face ids and UVs are retained.
 */
/** Primitive kinds accepted by `connect-points` (G06). */
export type ConnectPrimitiveKind = (typeof CONNECT_PRIMITIVE_VALUES)[number]
const CONNECT_PRIMITIVE_KINDS: readonly ConnectPrimitiveKind[] =
  CONNECT_PRIMITIVE_VALUES

/**
 * Connect two world endpoints with one sized box/cylinder strut (G06):
 * posed by midpoint, signed-axis rotation from +Y to the normalized
 * direction, and scale = transverse size × length, so both ends land
 * exactly on the endpoints. With `parentGroupId`, endpoints convert
 * world→parent-local (non-similarity parents reject `parent-shear`).
 */
/**
 * Distribute copies of one detail part across selected faces (G08):
 * triangle-area sampling with barycentric anchors from the scatter
 * mulberry32 stream, bounded separation retries, optional normal
 * alignment, and the shared expansion budgets. Exactly one target
 * mode: explicit `faceIds` or a bounded `selector` (≤64 faces).
 */
export interface DistributeDetailsCommand {
  type: 'distribute-details'
  /** Exact stored id of the detail part to copy. */
  partId: string
  /** Stable id base: copy k is `${idPrefix}-${k}`. */
  idPrefix: string
  /** Explicit surface face ids, 1..64 distinct. Mutually exclusive with selector. */
  faceIds?: string[]
  /** Bounded existing face selector. Mutually exclusive with faceIds. */
  selector?: FaceSelector
  /** Unsigned 32-bit mulberry32 seed, 0..4294967295. */
  seed: number
  /** Number of new copies, 1..256. */
  count: number
  /** Minimum world-space anchor separation, finite >= 0. */
  minSeparation?: number
  /** Rotate each copy's +Y onto the sampled face normal. */
  alignToNormal?: boolean
  /** Uniform scale range sampled per accepted copy. */
  scaleRange?: ScatterScalarRange
}

/** Seeded industrial preset kinds accepted by `detail-preset` (rei.1). */
export type DetailPresetKind = (typeof DETAIL_PRESET_VALUES)[number]

/** World-space axis-aligned keep-out box for `detail-preset` (rei.1). */
export interface DetailPresetKeepOut {
  min: Vec3
  max: Vec3
}

/**
 * Place one seeded industrial detail preset across bounded surface faces
 * (rei.1). Exactly one target mode (`faceIds` or `selector`, at most 64
 * faces). The planned copy count is `ceil(eligibleArea * density)` capped
 * by `maxCount`; `clearance` keeps presets off face edges and apart from
 * one another; world `keepOuts` reject protected anchors. Faces on
 * hidden parts, unsupported faces and faces too tight for the footprint
 * are skipped and reported by the planner preview. Every generated part
 * lives under one new removable `groupId` assembly and the whole command
 * is one undo step. Anchors sample surface triangles in world space and
 * placements are converted through `parentGroupId`, so a rotated parent
 * preserves alignment.
 */
export interface DetailPresetCommand {
  type: 'detail-preset'
  /** Preset recipe (`vent`, `access-cover`, `machinery`, `conduit`). */
  preset: DetailPresetKind
  /** Stable id of the new output group that owns every generated part. */
  groupId: string
  /** Stable id base for generated parts. */
  idPrefix: string
  /** Optional output group display name; defaults to "Industrial Details". */
  groupName?: string
  /** Optional parent group for the output assembly; null/omitted = root. */
  parentGroupId?: string | null
  /** Explicit surface face ids, 1..64 distinct. Mutually exclusive with selector. */
  faceIds?: string[]
  /** Bounded existing face selector. Mutually exclusive with faceIds. */
  selector?: FaceSelector
  /** Unsigned 32-bit mulberry32 seed, 0..4294967295. */
  seed: number
  /** Expected copies per square world unit of eligible surface, finite > 0. */
  density: number
  /** Optional world-space clearance added around the preset footprint. */
  clearance?: number
  /** Optional planned-copy cap (1..256), defaulting to 64. */
  maxCount?: number
  /** Optional uniform preset size multiplier, finite > 0, defaulting to 1. */
  scale?: number
  /** Optional world-space keep-out boxes (at most 32). */
  keepOuts?: DetailPresetKeepOut[]
  /** Optional RGBA integer override for every generated face. */
  baseColor?: Rgba
}

export interface ConnectPointsCommand {
  type: 'connect-points'
  /** Strut primitive: box (square section) or cylinder (diameter = size). */
  primitive: ConnectPrimitiveKind
  /** Optional caller-supplied stable id for the new part. */
  partId?: string
  /** World-space start endpoint. */
  from: Vec3
  /** World-space end endpoint. */
  to: Vec3
  /** Transverse size in world units (box side / cylinder diameter), finite and > 0. */
  size: number
  /** Cylinder radial segments 8, 16 or 32 (cylinder only). */
  segments?: number
  /** Optional parent group; endpoints are world points converted into its local space. */
  parentGroupId?: string | null
  /** Optional nonblank display name. */
  name?: string
  /** Optional integer sRGB base colour. */
  baseColor?: Rgba
}

export interface BendPartCommand {
  type: 'bend-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Longitudinal axis bent into the arc. */
  axis: EditAxis
  /** Transverse (radial) axis; must differ from `axis`. */
  transverseAxis: EditAxis
  /** Signed bend angle in degrees, finite with |angle| <= 180; 0 is a no-op. */
  angleDegrees: number
}

/**
 * Twist one part about an axis (S05): each vertex rotates in the
 * transverse plane about the transverse bounds centres by
 * `angleDegrees * normalized axial position * region weight`, so the
 * minimum-axial ring stays fixed and the maximum-axial ring takes the
 * full signed angle, right-handed about the positive axis direction.
 * The optional shared falloff `region` (the M01 shape) gates the
 * angle; omission means full weight. Axial coordinates, topology,
 * face ids, UV correspondence, paint and materials are retained.
 */
export interface TwistPartCommand {
  type: 'twist-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Axial direction twisted about (part-local). */
  axis: EditAxis
  /** Signed twist in degrees, finite with |angle| <= 360; 0 is a no-op. */
  angleDegrees: number
  /** Optional shared falloff region; omission is full weight. */
  region?: TaperRegionCommand
}

/**
 * Shear one part (M03): each vertex moves along `transverseAxis` by
 * `factor * (axial coordinate - axial bounds midpoint) * region
 * weight`, so opposite rings offset equally in opposite directions
 * and the midpoint ring stays fixed. Axes must be distinct. The
 * optional shared falloff `region` (the M01 shape) gates the
 * displacement; omission means full weight. Axial/third-axis
 * coordinates, topology, face ids, UV correspondence, paint,
 * materials, part transform, pivot and parent are retained.
 */
export interface ShearPartCommand {
  type: 'shear-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Axial direction measured from its bounds midpoint (part-local). */
  axis: EditAxis
  /** Displaced axis; must differ from `axis` (part-local). */
  transverseAxis: EditAxis
  /** Signed shear factor, finite; 0 is a no-op. */
  factor: number
  /** Optional shared falloff region; omission is full weight. */
  region?: TaperRegionCommand
}

/**
 * Relax one part mesh (M04): `iterations` simultaneous passes move
 * every movable vertex `strength * region weight` of the way
 * toward the average of its indexed mesh neighbours, each pass
 * reading only the previous pass buffer so the result is
 * storage-order independent. Boundary vertices and region-pinned
 * vertices never move but still anchor neighbours. The optional
 * shared falloff `region` (the M01 shape) gates the movement;
 * omission means full weight. Topology, face ids, UV
 * correspondence, paint, smooth-shading flags, materials, part
 * transform, pivot and parent are retained.
 */
export interface SmoothPartCommand {
  type: 'smooth-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Simultaneous passes, a safe integer in 1..16. */
  iterations: number
  /** Relaxation strength in [0, 1]; 0 is a no-op. */
  strength: number
  /** Optional shared falloff region; omission is full weight. */
  region?: TaperRegionCommand
}

/**
 * Displace one part along its averaged incident unit normals with
 * deterministic seeded relief (M05): each vertex moves by
 * `amplitude * (2u - 1) * region weight` along its unit-normal
 * average from the original geometry, one mulberry32 draw per
 * vertex in stored order (the `randomize-vertices` seed
 * conventions, u = draw/4294967295). Offsets are bounded by
 * `|amplitude|` and follow curved surfaces; negative amplitude
 * flips the relief. A vertex that would move without an
 * unambiguous normal rejects `ambiguous-normal` at plan time.
 * Topology, face ids, UV correspondence, paint, smooth-shading
 * flags, materials, part transform, pivot and parent are retained.
 */
export interface DisplacePartCommand {
  type: 'displace-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Unsigned 32-bit mulberry32 seed, 0..4294967295. */
  seed: number
  /** Signed displacement bound in part-local units; 0 is a no-op. */
  amplitude: number
  /** Optional shared falloff region; omission is full weight. */
  region?: TaperRegionCommand
}

/**
 * Subdivide one straight extrusion at shared axial planes (M02).
 * The part must be a straight prism along `axis` — planar convex quad
 * walls with two vertices on each opposing end plane and axial edges
 * parallel to the axis, optional planar end caps, and no vertex
 * between the end planes. Each wall is rebuilt as `segments` ordered
 * strips at uniform axial planes; every distinct axial edge cut is
 * created once and shared by all neighbouring strips (one shared
 * vertex per edge per cut). The first strip keeps the source face id;
 * mapped UVs interpolate per face edge; end caps and original vertices
 * are retained unchanged.
 */
export interface SubdividePartCommand {
  type: 'subdivide-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Axial direction of the extrusion (part-local). */
  axis: EditAxis
  /** Axial intervals per wall, a safe integer in 2..64. */
  segments: number
}

/**
 * Shell one planar sheet into a closed thin solid (M06). The part must
 * be a single connected, consistently wound planar sheet of solid
 * faces with one simple convex boundary cycle. Front faces keep their
 * ids; one inner vertex per original is offset inward (against the
 * sheet normal) by `thickness`; inner faces reverse their source loops
 * and rim quads bridge only the boundary edges, closing the solid.
 */
export interface ShellPartCommand {
  type: 'shell-part'
  /** Exact stored id of an existing part. */
  partId: string
  /** Finite positive solid thickness in part-local units. */
  thickness: number
}

/**
 * Conform one part onto a different target part (M07). Target
 * triangles are transformed into source space through the relative
 * world matrix; each source vertex moves along the signed
 * source-local `axis` (exactly `direction` +1/-1) to its closest
 * nonnegative hit within `maxDistance` source-local units, ties
 * broken by stored target face order then triangle order. The
 * target is read-only and never modified. Topology, face ids, UVs,
 * paint, materials, part transform, pivot and parent of the source
 * are retained.
 */
export interface ConformPartCommand {
  type: 'conform-part'
  /** Exact stored id of the existing source part to move. */
  partId: string
  /** Exact stored id of the existing target part; must differ from partId. */
  targetPartId: string
  /** Source-local ray axis. */
  axis: EditAxis
  /** Ray sign along `axis`: exactly 1 or -1. */
  direction: number
  /** Maximum hit distance in source-local units; finite and > 0. */
  maxDistance: number
}

/**
 * Bridge two open boundary loops within one part (M08). `loopA` and
 * `loopB` are ordered equal-length (3..32) disjoint vertex-id cycles
 * on the part, paired index-wise and traversed in opposite boundary
 * senses. Existing faces and adjacent paint are preserved; solid
 * bridge strips are appended without flipping adjacent winding.
 */
export interface BridgeLoopsCommand {
  type: 'bridge-loops'
  /** Exact stored id of an existing part. */
  partId: string
  /** Ordered vertex ids of the first open boundary cycle. */
  loopA: string[]
  /** Ordered vertex ids of the second cycle, index-paired with loopA. */
  loopB: string[]
  /** Optional solid colour for the bridge faces. */
  baseColor?: Rgba
}

/**
 * Pull one face along its outward normal, preserving the cap's paint.
 *
 * Runs through the editor's `pullFaceWithUvs` operation with explicit pull
 * only (no neighbouring auto-join): the cap keeps its id, colour, texture,
 * slot and UVs, each perimeter edge gains an outward-wound side quad with
 * its own allocated paint region, and the original corners stay for
 * neighbouring faces. `distance` is a finite nonzero part-local offset;
 * the kernel requires it to be positive.
 */
export interface PullFaceCommand {
  type: 'pull-face'
  /** Exact stored id of an existing part. */
  partId: string
  /** Exact stored id of a face on that part. */
  faceId: string
  /** Finite nonzero (kernel-positive) distance along the outward normal. */
  distance: number
}

/**
 * Inset one face to its centre at the fixed editor scale (0.75), preserving
 * paint. Runs through the editor's `insetFaceWithPaint` operation: the
 * centre keeps the requested face id (and its slot paint for shared-atlas
 * faces, with UVs cropped by the same factor), each border quad receives
 * its own allocated paint region, and the outer corners stay for
 * neighbouring faces.
 */
export interface InsetFaceCommand {
  type: 'inset-face'
  /** Exact stored id of an existing part. */
  partId: string
  /** Exact stored id of a face on that part. */
  faceId: string
}

/**
 * Align several parts' world-bounds centres on one axis to an anchor part.
 *
 * Runs through the editor's `alignPartsToAnchor` operation: only the
 * chosen world coordinate moves (converted through each part's parent
 * chain), while other coordinates, rotations, scales, pivots and the
 * anchor record are preserved. The anchor is explicit here (the kernel
 * anchors on the last selected part, so the planner orders it last).
 */
export interface AlignPartsCommand {
  type: 'align-parts'
  /** Two to 64 distinct stored part ids, including the anchor. */
  partIds: string[]
  /** Exact stored id of the anchor part; must be one of `partIds`. */
  anchorId: string
  /** World axis whose bounds-centre coordinate is matched. */
  axis: EditAxis
}

/** Exact part-local lengths requested by `set-dimensions`, per axis. */
export interface PartDimensionsInput {
  /** Exact local length on x: mesh x extent × |scale.x|. */
  x?: number
  /** Exact local length on y: mesh y extent × |scale.y|. */
  y?: number
  /** Exact local length on z: mesh z extent × |scale.z|. */
  z?: number
}

/**
 * Set exact part-local lengths on the requested axes via local scale.
 *
 * Length on an axis is defined as the local mesh extent on that axis
 * times the absolute local scale on that axis, before ancestor
 * transforms. Only the local scale changes (sign preserved); position,
 * rotation, pivot, mesh and unspecified axes are untouched.
 */
export interface SetDimensionsCommand {
  type: 'set-dimensions'
  /** Exact stored id of an existing part. */
  partId: string
  /** One or more positive finite lengths keyed by axis. */
  dimensions: PartDimensionsInput
}

/**
 * Create a fresh arbitrary-UV paint sheet and map one solid face onto it.
 *
 * The sheet is a new texture record with imported-image semantics
 * (kind `imported`, null URI, clamp sampling, the part as sole owner)
 * filled with `background`; the face takes it with slot 0 (the imported
 * convention) and UVs fitted from its planar loop — aspect-preserving,
 * centred, at pixel centres in upper-left-origin coordinates. Existing
 * slot pages are untouched.
 */
/** Projection planes accepted by `project-uv`, as (u, v) axis pairs. */
export type ProjectUvPlane = (typeof PROJECT_UV_PLANE_VALUES)[number]

/** Integer top-left pixel rectangle for `project-uv`. */
export interface UvRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Project a face selection into one continuous UV rectangle on a sheet.
 *
 * One shared projected AABB over all selected faces' corners on the
 * chosen part-local plane maps into `rect` at pixel centres; the
 * positive second axis points up (toward smaller pixel rows) unless
 * `flipV` inverts it, and `flipU` mirrors u. Selected faces must be
 * solid or already arbitrarily mapped onto the target sheet; texture
 * pixels are never touched.
 */
/** Continuous pixel-space point for `transform-uv` pivot/scale/offset. */
export interface UvPixelPoint {
  x: number
  y: number
}

/**
 * Numerically transform UV loops of faces already mapped onto one sheet.
 *
 * Per corner, in continuous pixel coords `p = (u·texW − 0.5, v·texH − 0.5)`
 * (texel-centre convention): scale about `pivotPx`, then rotate
 * `quarterTurns` clockwise in screen coords ((dx,dy) → (−dy,dx) per
 * turn, normalized mod 4), then translate by integer `offsetPx`, and
 * convert back at pixel centres. Any resulting UV outside [0,1]
 * rejects naming the offending faces; overlapping results are allowed.
 * Pixels, geometry and corner order are untouched.
 */
/**
 * Replace one texture's named paint layout (regions + lock flag).
 *
 * `regions: []` with `locked: false` clears the layout. When the
 * current layout is locked, only a pure unlock is allowed (identical
 * regions with `locked: false`); any other change rejects with
 * `layout-locked`. Re-applying the identical layout is a no-op.
 */
export interface SetSheetLayoutCommand {
  type: 'set-sheet-layout'
  /** Exact stored id of an existing texture. */
  textureId: string
  /** At most 64 unique named in-bounds integer rectangles (may overlap). */
  regions: SheetRegionRect[]
  /** Lock flag for the new layout; locked requires nonempty regions. */
  locked: boolean
}

export interface TransformUvCommand {
  type: 'transform-uv'
  /** Exact stored id of an existing part. */
  partId: string
  /** One to MAX_PROJECT_FACES distinct face ids on the part, all on one sheet. */
  faceIds: string[]
  /** Pivot in sheet pixel coordinates (upper-left origin). */
  pivotPx: UvPixelPoint
  /** Per-axis scale factors, each finite and in (0, MAX_TRANSFORM_UV_SCALE]. */
  scale: UvPixelPoint
  /** Clockwise quarter turns about the pivot; normalized mod 4. */
  quarterTurns: number
  /** Integer pixel translation applied last. */
  offsetPx: UvPixelPoint
}

export interface ProjectUvCommand {
  type: 'project-uv'
  /** Exact stored id of an existing part. */
  partId: string
  /** One to MAX_PROJECT_FACES distinct face ids on the part. */
  faceIds: string[]
  /** Existing non-atlas sheet texture id. */
  textureId: string
  /** Part-local projection plane as an (u, v) axis pair. */
  plane: ProjectUvPlane
  /** Integer rectangle in sheet pixels, fully inside the texture. */
  rect: UvRect
  /** Mirror the u axis within the rectangle; defaults to false. */
  flipU?: boolean
  /** Invert the default vertical (second-axis-up) mapping. */
  flipV?: boolean
}

export interface CreatePaintSheetCommand {
  type: 'create-paint-sheet'
  /** Stable id for the new sheet texture; must be unoccupied. */
  textureId: string
  /** Nonblank sheet name, carried as the imported source name. */
  name: string
  /** Exact stored id of an existing part (the sheet owner). */
  partId: string
  /** Exact stored id of a solid face on that part. */
  faceId: string
  /** Sheet width in pixels, integer 1..MAX_SHEET_DIMENSION. */
  width: number
  /** Sheet height in pixels, integer 1..MAX_SHEET_DIMENSION. */
  height: number
  /** Solid RGBA fill every sheet texel starts with. */
  background: Rgba
}

/**
 * Variable-resolution paint region for one solid planar face (P07):
 * a fresh sheet of exactly `width` × `height` texels with the face
 * projected over the entire rect (full-bleed, unlike create-paint-sheet's
 * aspect fit). Same identity/cap contract as create-paint-sheet.
 */
export interface AllocateFaceRegionCommand {
  type: 'allocate-face-region'
  /** Stable id for the new region sheet texture; must be unoccupied. */
  textureId: string
  /** Nonblank sheet name, carried as the imported source name. */
  name: string
  /** Exact stored id of an existing part (the sheet owner). */
  partId: string
  /** Exact stored id of a solid face on that part. */
  faceId: string
  /** Region width in pixels, integer 1..MAX_SHEET_DIMENSION. */
  width: number
  /** Region height in pixels, integer 1..MAX_SHEET_DIMENSION. */
  height: number
  /** Solid RGBA fill every region texel starts with. */
  background: Rgba
}

/**
 * Set or clear the authored smooth-shading flag on faces of one part.
 *
 * An omitted `faceIds` selects every face on the part; an explicit list must
 * be nonempty, unique, and name faces on that part. Sidedness, paint, loops
 * and UVs are preserved; setting the already-authored flag is a no-op.
 */
export interface SetFaceShadingCommand {
  type: 'set-face-shading'
  /** Exact stored id of an existing part. */
  partId: string
  /** True to set the smooth flag, false to clear it. */
  smoothShading: boolean
  /** Optional nonempty unique face ids on the part; omission means all faces. */
  faceIds?: string[]
}

/** Which pair of opposite edges a `cut-face` joins, in source loop order. */
export type CutFaceDirectionValue = 0 | 1

/**
 * Split one planar convex quad along opposite edges.
 *
 * Direction 0 joins edges 0 and 2, direction 1 joins edges 1 and 3; the cut
 * sits at `fraction` (0.05 through 0.95) along each. Neighbouring loops that
 * walk a cut edge gain the same new vertex with their own affine UV. The
 * child containing the original first corner keeps the source face id.
 */
export interface CutFaceCommand {
  type: 'cut-face'
  /** Exact stored id of an existing part. */
  partId: string
  /** Exact stored id of a four-corner face on that part. */
  faceId: string
  direction: CutFaceDirectionValue
  fraction: number
}

/** Strip segment counts accepted by `bevel-edge`. */
export type BevelEdgeSegments = (typeof BEVEL_EDGE_SEGMENT_VALUES)[number]

/**
 * Bevel one eligible convex edge of a closed mesh.
 *
 * Retained incident and end faces keep their affine paint; the new strip
 * faces receive fresh atlas paint regions in the candidate. Any failure —
 * width, topology, paint map or allocation — discards the whole batch. The
 * two bevel endpoint vertices are retired by the trim.
 */
export interface BevelEdgeCommand {
  type: 'bevel-edge'
  /** Exact stored id of an existing part. */
  partId: string
  /** Exactly two distinct vertex ids on the part forming one convex edge. */
  vertexIds: [string, string]
  /** Positive part-local setback width measured in each incident face. */
  width: number
  /** Strip segment count: 1, 2 or 3. */
  segments: BevelEdgeSegments
}

/**
 * Apply one world-space delta to two or more explicit parts about their
 * combined world-bounds centre, the same centre the shared viewport gizmo
 * uses. With centre `c` and translation `t`, the delta is
 * `T(c + t) * R * S * T(-c)`: `rotation` is a world XYZW quaternion
 * (identity when omitted) and `scale` holds positive world multipliers
 * (unit when omitted). At least one delta field is required. A
 * translation-only delta preserves each part's rotation and signed scale;
 * a singular or shear-producing result for any member rejects atomically.
 */
export interface TransformPartsCommand {
  type: 'transform-parts'
  /** Unique stored part ids, at least two members. */
  partIds: string[]
  /** Optional world-space translation delta about the shared centre. */
  translation?: Vec3
  /** Optional world-space quaternion delta about the shared centre. */
  rotation?: Quaternion
  /** Optional positive world-space scale multipliers about the centre. */
  scale?: Vec3
}

/**
 * Group two or more sibling parts under a new caller-supplied group.
 *
 * The new group keeps an identity local matrix with its pivot at the group
 * centre, so every child keeps its local transform, world placement and
 * animation tracks. The caller chooses `groupId` so later commands in the
 * same batch can reference the new group.
 */
export interface GroupPartsCommand {
  type: 'group-parts'
  /** Unique stored sibling part ids, at least two members. */
  partIds: string[]
  /** New stable group id, unique across parts and groups. */
  groupId: string
  /** Nonblank display name of at most 120 Unicode code points. */
  name: string
}

/**
 * Fuse two or more closed sibling solids into one destination part through
 * the cancellable Weld worker.
 *
 * The destination keeps its id, local transform, pivot and parent; every
 * other input is consumed. The rebuilt exterior is flat and single-sided:
 * compatible paint transfers directly and mixed surfaces are baked onto a
 * new sheet owned by the destination. Locked or hidden inputs, directly
 * keyed parts, unsupported solids, disconnected exteriors and paint
 * allocation failures discard the whole batch. This command needs the
 * asynchronous (desktop MCP) execution path; the synchronous API rejects
 * it with `weld-async-required`.
 */
export interface WeldPartsCommand {
  type: 'weld-parts'
  /** Unique stored sibling part ids, at least two members. */
  partIds: string[]
  /** One of `partIds`; preserved as the welded part. */
  destinationId: string
}

/**
 * Repeat one part along a parent-local offset as independent editable copies.
 *
 * Steps are numbered from the source: step `k` sits at the source position
 * plus `k * offset` (parent-local, since copies keep the source parent).
 * `count` is the total number of steps. With `includeSource` true (the
 * default) step 0 is the existing source part — it keeps its id and is not
 * recreated — and steps `1..count-1` are new copies, so `count: 1` creates
 * nothing. With `includeSource: false` the source is not counted and steps
 * `1..count` are new copies. A zero offset is legal and stacks the copies
 * exactly on the source position.
 *
 * Each step `k >= 1` gets the deterministic stable id `${idPrefix}-${k}`;
 * the prefix itself is never created, and any collision with an existing
 * part or group (including ids created earlier in the batch) rejects the
 * whole batch with `duplicate-id` on `idPrefix`. Copies are named
 * `${source name} ${k}` and inherit the source parent, rotation, scale and
 * pivot. Copy and texture behaviour matches `duplicate-part` exactly:
 * fresh part, vertex, face and texture ids, independent atlas regions with
 * the source pixels carried over, and no animation tracks.
 *
 * Generation is bounded by the shared expansion budgets declared in
 * `editBatchDeclarations.ts` (steps and faces per command; generated
 * parts, faces and parts+faces+vertices work per batch, summed with
 * ordinary commands). The planner preflights the full command before
 * creating any copy; over-budget input rejects with
 * `expansion-budget-exceeded` on `count` and publishes nothing. The whole
 * array commits as one undo step.
 */
/**
 * Repeat one part around a parent-local axis through an explicit pivot as
 * independent editable copies.
 *
 * Steps are numbered from the source exactly as in `linear-array`: with
 * `includeSource` true (the default) step 0 is the existing source — it
 * keeps its id, is not recreated and is never moved (not even by
 * `phaseDegrees`) — and steps `1..count-1` are new copies, so `count: 1`
 * creates nothing. With `includeSource: false` the source is not counted
 * and steps `1..count` are new copies. The endpoint divisor uses the
 * total step count: `count` when the source is included, `count + 1`
 * when it is not (its slot still occupies the circle).
 *
 * Step `k` sits at `pivot + R(phase + k * stepAngle) * (source - pivot)`
 * (parent-local, since copies keep the source parent), where `R` is the
 * right-handed rotation about `axis` and `stepAngle` is:
 *
 * - `sweepDegrees / totalSteps` for a complete circle
 *   (`|sweepDegrees| == 360`): the last copy stops one step short of the
 *   seam, so no two items share a position (16 panels at 22.5deg steps).
 * - `sweepDegrees / (totalSteps - 1)` for a partial arc
 *   (`|sweepDegrees| < 360`): both endpoints are inclusive, the last
 *   copy landing exactly on the sweep angle.
 *
 * Sweeps beyond ±360 are rejected (`invalid-sweep`): a multi-turn sweep
 * would only revisit positions. A zero sweep is legal and stacks every
 * copy at the phase angle; a source sitting on the pivot (radius zero)
 * stacks every copy at the pivot while rotation alignment still applies.
 *
 * Each step `k >= 1` gets the deterministic stable id `${idPrefix}-${k}`;
 * collisions reject with `duplicate-id` on `idPrefix`. Copies are named
 * `${source name} ${k}`, keep the source parent, scale and pivot, and
 * otherwise follow `duplicate-part` exactly (fresh ids and atlas
 * regions, no animation tracks). With `alignRotation` true (the
 * default) a copy rotation is `axisRotation(stepAngle_k) *
 * sourceRotation` (the same composition the position uses); with it
 * false the source rotation is kept verbatim. Generation is preflighted
 * against the shared expansion budgets before any copy is created;
 * over-budget input rejects with `expansion-budget-exceeded` on `count`
 * and publishes nothing. The whole array commits as one undo step.
 */
export interface RadialArrayCommand {
  type: 'radial-array'
  /** Exact stored id of an existing part (or one created earlier in the batch). */
  partId: string
  /** Parent-local rotation axis. */
  axis: EditAxis
  /** Parent-local centre of rotation. */
  pivot: Vec3
  /**
   * Signed total sweep in degrees, finite with |sweep| <= 360. Negative
   * mirrors the angles; ±360 is a seam-free complete circle.
   */
  sweepDegrees: number
  /**
   * Total steps including the source step when `includeSource` is true:
   * a safe integer in the inclusive range
   * MIN_EXPANSION_STEPS..MAX_EXPANSION_STEPS_PER_COMMAND (1..256).
   */
  count: number
  /**
   * Stable id base for generated copies: step `k` is `${idPrefix}-${k}`.
   * The generated id must fit the 128-character stable-id limit.
   */
  idPrefix: string
  /**
   * Initial angle offset in degrees added to every copy step angle;
   * finite when present, defaults to 0. Never moves the included source.
   */
  phaseDegrees?: number
  /**
   * Whether copy rotations compose the axis rotation with the source
   * rotation. Defaults to true; false keeps the source rotation verbatim.
   */
  alignRotation?: boolean
  /**
   * Whether step 0 is the existing source. Defaults to true; false copies
   * start at step 1 and `count` counts only the new copies.
   */
  includeSource?: boolean
}

/**
 * Repeat one group subtree around a parent-local axis through an explicit
 * pivot as independent editable copies, reusing the `radial-array` seam and
 * include-source rules plus the `instance-group` copy and link core.
 *
 * Steps are numbered from the source exactly as in `radial-array`: with
 * `includeSource` true (the default) step 0 is the existing source group —
 * it keeps its id, is not recreated and is never moved (not even by
 * `phaseDegrees`) — and steps `1..count-1` are new copies, so `count: 1`
 * creates nothing. With `includeSource: false` the source is not counted
 * and steps `1..count` are new copies. The endpoint divisor uses the total
 * step count: `count` when the source is included, `count + 1` when it is
 * not (its slot still occupies the circle).
 *
 * Copy-root step `k` sits at
 * `pivot + R(phase + k * stepAngle) * (source root position - pivot)`
 * (parent-local, since copies keep the source root parent), where `R` is
 * the right-handed rotation about `axis` and `stepAngle` is:
 *
 * - `sweepDegrees / totalSteps` for a complete circle
 *   (`|sweepDegrees| == 360`): the last copy stops one step short of the
 *   seam, so no two copies share a position (16 districts at 22.5deg
 *   steps).
 * - `sweepDegrees / (totalSteps - 1)` for a partial arc
 *   (`|sweepDegrees| < 360`): both endpoints are inclusive, the last copy
 *   landing exactly on the sweep angle.
 *
 * Each step gets the placement id `${idPrefix}-${k}`, and every copied node
 * (root included) remaps to `${idPrefix}-${k}-${sourceId}` exactly as in
 * `instance-group`; collisions reject with `duplicate-id` on `idPrefix`.
 * Copy semantics match `duplicate-group`
 * exactly (fresh part, vertex, face and texture ids, independent atlas
 * regions with copied paint, no animation tracks), with the copy root
 * parented under the source root parent and named
 * `${source root name} ${k}`; descendants keep their source parent-local
 * transforms and are named `${source name} copy`. With `alignRotation` true
 * (the default) a copy-root rotation is `axisRotation(stepAngle_k) *
 * sourceRotation`; with it false the source rotation is kept verbatim.
 * With `linked` true each copy additionally records a source link exactly
 * as `instance-group` does.
 *
 * Source guards and the shared expansion ledger match `instance-group`:
 * locked subtree nodes or a locked ancestor, authored keys anywhere in the
 * subtree and Shared Rig controls reject before any copy, and nested parts,
 * textures and expanded work are planned together against the per-command
 * and per-batch budgets. Over-budget input rejects with
 * `expansion-budget-exceeded` on `count`, reporting the exact copy count and
 * per-copy part/face/vertex totals, and publishes nothing. The whole array
 * commits as one undo step.
 */
export interface RadialGroupArrayCommand {
  type: 'radial-group-array'
  /** Exact stored id of an existing group (or one created earlier in the batch). */
  groupId: string
  /** Parent-local rotation axis. */
  axis: EditAxis
  /** Parent-local centre of rotation. */
  pivot: Vec3
  /**
   * Signed total sweep in degrees, finite with |sweep| <= 360. Negative
   * mirrors the angles; ±360 is a seam-free complete circle.
   */
  sweepDegrees: number
  /**
   * Total ring slots including the source slot when `includeSource` is
   * true: a safe integer in the inclusive range
   * MIN_EXPANSION_STEPS..MAX_EXPANSION_STEPS_PER_COMMAND (1..256).
   */
  count: number
  /**
   * Stable id base for generated copies: step `k` uses placement id
   * `${idPrefix}-${k}` and every copied node (root included) is
   * `${idPrefix}-${k}-${sourceId}`. Every generated id must fit the
   * 128-character stable-id limit.
   */
  idPrefix: string
  /**
   * Initial angle offset in degrees added to every copy step angle;
   * finite when present, defaults to 0. Never moves the included source.
   */
  phaseDegrees?: number
  /**
   * Whether copy-root rotations compose the axis rotation with the source
   * rotation. Defaults to true; false keeps the source rotation verbatim.
   */
  alignRotation?: boolean
  /**
   * Whether step 0 is the existing source group. Defaults to true; false
   * copies start at step 1 and `count` counts only the new copies.
   */
  includeSource?: boolean
  /**
   * Whether each copy also records a source link (instance-group I03
   * semantics). Defaults to false.
   */
  linked?: boolean
  /**
   * Persist the resolved ring as a radial-assembly recipe (VUB.5). Defaults
   * to false; true records slot ids, correspondence, poses and digests so
   * `update-radial-assembly` can regenerate and `bake-recipe` can drop
   * ownership.
   */
  recipe?: boolean
  /**
   * Spoke template part inside the source subtree (`recipe: true` only).
   * Every slot receives a fitted copy spanning the pivot and its district
   * ring anchor.
   */
  spokePartId?: string
  /** Canonical spoke part-local long axis; defaults to x. */
  spokeAxis?: EditAxis
  /** District-local ring contact offset; defaults to the origin. */
  spokeRingOffset?: Vec3
  /** Distance pulled in from the hub end; defaults to 0. */
  spokeHubInset?: number
  /** Distance pulled in from the ring end; defaults to 0. */
  spokeRingInset?: number
}

/**
 * Change one persisted radial assembly's district count, ring radius, phase
 * or sweep (VUB.5). Omitted fields keep the stored layout values.
 */
export interface UpdateRadialAssemblyCommand {
  type: 'update-radial-assembly'
  /** Exact stored id of a group that owns a radial-assembly recipe. */
  sourceGroupId: string
  /** Replacement ring slots: safe integer 1-256. */
  count?: number
  /** Replacement ring radius: finite, > 0. */
  radius?: number
  /** Replacement initial angle offset in degrees. */
  phaseDegrees?: number
  /** Replacement signed total sweep in degrees (|sweep| <= 360). */
  sweepDegrees?: number
}

/**
 * Mirror a whole group subtree as an editable mirrored hierarchy.
 *
 * The mirror plane is the named axis plane through the origin of the source
 * root group's parent space: a point `p` expressed in that parent space maps
 * to `p` with its `axis` coordinate negated, regardless of any transforms
 * above the parent. The mirrored root group is parented under the same
 * parent as the source root. Every descendant group and part is copied with
 * its local transform conjugated by that reflection (position and pivot
 * reflected, scale kept, rotation replaced by `R * rotation * R^-1`), so for
 * every descendant part both its world origin and every mesh vertex land
 * exactly on the reflection of the source point in root-parent space — this
 * holds through nested subgroups and rotated or non-uniformly scaled
 * ancestors inside the subtree. Face corner loops reverse together with
 * their UVs (winding and paint placement preserved), and each copied part
 * gets fresh part/vertex/face/texture ids and independent atlas regions, so
 * the mirrored side paints and edits independently. Copied parts start
 * without animation tracks.
 *
 * Descendant ids are remapped deterministically as `${idPrefix}-${sourceId}`
 * (root included); collisions with existing nodes, collisions inside the
 * generated set, and generated ids over the 128-character stable-id limit
 * are preflight-rejected (`duplicate-id` / `invalid-id` on `idPrefix`)
 * before anything is copied. The mirrored root takes the optional `name`
 * (default `${source name} mirror`); every other mirrored node is named
 * `${source name} mirror`. An empty group mirrors to a single empty mirrored
 * group under the same parent.
 *
 * Unsupported subtrees reject explicitly with the document unchanged (never
 * silently dropped or partially copied): any locked node in the subtree or a
 * locked ancestor of the source root (`part-locked` on `groupId`); any part
 * or group in the subtree with authored keys in any clip (`keyed-subtree` on
 * `groupId`); any Shared Rig control in the subtree
 * (`mirror-group-rig-member` on `groupId`). The subtree's generated parts,
 * faces and vertices are preflighted against the shared expansion budgets
 * before creation (`expansion-budget-exceeded` on `groupId`). The whole
 * mirror commits as one undo step.
 */
export interface MirrorGroupCommand {
  type: 'mirror-group'
  /** Exact stored id of an existing group (or one created earlier in the batch). */
  groupId: string
  /** Axis of the mirror plane in the source root's parent space. */
  axis: EditAxis
  /**
   * Stable id base for remapped nodes: source id `x` becomes `${idPrefix}-x`.
   * Every generated id must fit the 128-character stable-id limit.
   */
  idPrefix: string
  /** Display name for the mirrored root group; defaults to `${source name} mirror`. */
  name?: string
}

/**
 * Deep static copy of one group subtree without mirroring (I01): the
 * mirror-group hierarchy remap with no reflection. Every copied node keeps
 * its parent-local TRS/pivot verbatim (the copy root additionally takes the
 * optional parent-space `offset`), ids remap as `${idPrefix}-${sourceId}`,
 * and copied parts start without animation tracks. Locked subtrees, authored
 * keys (`keyed-subtree`) and Shared Rig controls
 * (`duplicate-group-rig-member`) reject; generation preflights the shared
 * expansion budgets. The whole copy commits as one undo step.
 */
export interface DuplicateGroupCommand {
  type: 'duplicate-group'
  /** Exact stored id of an existing group (or one created earlier in the batch). */
  groupId: string
  /**
   * Stable id base for remapped nodes: source id `x` becomes `${idPrefix}-x`.
   * Every generated id must fit the 128-character stable-id limit.
   */
  idPrefix: string
  /** Display name for the copied root group; defaults to `${source name} copy`. */
  name?: string
  /** Parent-space offset added to the copy root position only. */
  offset?: Vec3
}

/** One named stamped placement for `instance-group` (I02). */
export interface InstancePlacement {
  /** Stable placement id; copied node ids are `${id}-${sourceId}`. Must be unique within the command. */
  id: string
  /** Absolute parent-local copy-root position. */
  position: Vec3
  /** Copy-root rotation; omitted keeps the source root rotation. */
  rotation?: Quaternion
  /** Copy-root scale; omitted keeps the source root scale. */
  scale?: Vec3
  /** Display name for this copy root; defaults to `${source name} copy`. */
  name?: string
  /** Per-instance material overrides (I07, linked placements): source material id → replacement id. */
  materialOverrides?: Record<string, string>
}

/**
 * Stamp several static copies of one group at explicit poses (I02):
 * `linked: false` materialized copies through the duplicate-group core,
 * one per named placement, in one atomic command (one undo step).
 * Duplicate placement ids or generated-id collisions, locks, authored
 * keys, Shared Rig membership and summed expansion budgets preflight
 * before the first copy, so any failure preserves the whole document.
 */
/**
 * Detach one linked instance (I04, make-unique): clears only the
 * selected link record; meshes, transforms and paint stay exactly in
 * place. The copy root id (or any mapped copy node/face id of that
 * instance) selects the link.
 */
/**
 * Refresh linked instances from their sources (I05): copies
 * source-local transforms and vertex positions into linked copies at
 * unchanged topology, keeping each copy root's placement and stable
 * destination ids. Omitted `copyRootId` refreshes every live link.
 */
/**
 * Set or clear one per-instance named-material override on a linked
 * copy (I07): faces of this copy whose source counterpart carries
 * `sourceMaterialId` resolve to `replacementMaterialId` instead
 * (null clears, restoring the source binding), immediately and on
 * refresh. Persisted by source material id in the link record.
 */
export interface SetInstanceMaterialOverrideCommand {
  type: 'set-instance-material-override'
  /** Copy root id (or any mapped copy node/face id) of the instance. */
  copyRootId: string
  /** Source named material to remap on this instance only. */
  sourceMaterialId: string
  /** Replacement named material, or null to clear the override. */
  replacementMaterialId: string | null
}

export interface RefreshInstancesCommand {
  type: 'refresh-instances'
  /** Optional single instance to refresh (copy root or any mapped copy node/face id). */
  copyRootId?: string
}

/**
 * Mark mapped copy faces as locally painted (I09): their destination slot
 * pixels stop following the source on refresh; every other mapped face
 * keeps propagating. Persisted by source part and face identity in the
 * link record.
 */
export interface SetInstancePaintOverrideCommand {
  type: 'set-instance-paint-override'
  /** Copy root id (or any mapped copy node/face id) of the instance. */
  copyRootId: string
  /** Mapped copy face ids to protect (1..64 distinct stored ids). */
  faceIds: string[]
}

/**
 * Clear per-instance paint protection (I09): listed copy faces follow the
 * source again on refresh; omitting `faceIds` clears every override on the
 * instance. Pixels are not touched until the next refresh.
 */
export interface ClearInstancePaintOverrideCommand {
  type: 'clear-instance-paint-override'
  /** Copy root id (or any mapped copy node/face id) of the instance. */
  copyRootId: string
  /** Mapped copy face ids to release; omitted clears every override. */
  faceIds?: string[]
}

export interface MakeUniqueCommand {
  type: 'make-unique'
  /** Copy root group id (or any mapped copy node/face id) of the instance to detach. */
  copyRootId: string
}

export interface InstanceGroupCommand {
  type: 'instance-group'
  /** Exact stored id of an existing group (or one created earlier in the batch). */
  groupId: string
  /** Link mode; must be false when supplied (linked instances are a later release). */
  linked?: boolean
  /** Ordered named placements, 1..MAX_INSTANCE_PLACEMENTS entries. */
  placements: InstancePlacement[]
}

/** Parent-local axis-aligned box: an inclusive {min, max} range per axis. */
export interface ScatterBounds {
  min: Vec3
  max: Vec3
}

/** Inclusive numeric range: a sampled value lies between min and max. */
export interface ScatterScalarRange {
  min: number
  max: number
}

/**
 * Scatter independent editable copies of one part at deterministic seeded
 * positions inside parent-local bounds.
 *
 * Copies-only (the divergence from the array commands): there is no
 * `includeSource`. `count` is the number of NEW copies by that exact
 * number, ids `${idPrefix}-${k}` for k = 1..count; the source keeps its
 * id, transform and parent and is never moved or counted. Copies are
 * parented exactly like the source (no parent override field, as for the
 * arrays) and bounds/exclusions are expressed in that parent space.
 *
 * Determinism: placement is a pure function of the command and the
 * working document. A mulberry32 PRNG seeded with `seed` (integer ops
 * only via Math.imul/>>>0; never Math.random) yields unsigned 32-bit
 * draws; each unit sample is draw/4294967295 in [0, 1], mapped
 * inclusively into its range and clamped so rounding can never push a
 * sample outside it. Per attempt the stream draws position x, y, z; a
 * sample inside any exclusion (boundary inclusive) is discarded after
 * exactly those draws and resampled. An accepted attempt then draws a
 * rotation-axis triple (components 2u-1, normalized; a triple whose
 * squared norm is below 1e-12 is discarded and redrawn), the rotation
 * angle, and the uniform scale scalar, in that order — always, even
 * when a range is omitted or degenerate, so the stream depends only on
 * the seed and the attempt sequence, never on which optional fields
 * were spelled out.
 *
 * Defaults: omitted `rotationDegrees` is {min: 0, max: 360} (a full-turn
 * random orientation); omitted `scaleRange` is {min: 1, max: 1} (source
 * scale verbatim); omitted `exclusions` is none. Copy rotation is
 * axisRotation(sampledAngle) * sourceRotation, normalized (angle 0
 * keeps the source rotation); copy scale is the sampled scalar times
 * the source scale on every axis. Overlaps between copies are NOT
 * checked: placement is point sampling of origins, with no volume.
 *
 * Attempts are bounded (100 position samples per copy,
 * {@link MAX_SCATTER_ATTEMPTS_PER_COMMAND} per command). All placements
 * are computed before any copy is created; when the caps cannot place
 * `count` copies the whole command rejects with
 * `scatter-placement-failed` on `count` and publishes nothing. Copy and
 * texture behaviour matches `duplicate-part` exactly (fresh ids and
 * atlas regions, no animation tracks); copies are named
 * `${source name} ${k}` and keep the source pivot. Generation is
 * preflighted against the shared expansion budgets before creation.
 * The whole scatter commits as one undo step.
 */
export interface ScatterPartsCommand {
  type: 'scatter-parts'
  /** Exact stored id of an existing part (or one created earlier in the batch). */
  partId: string
  /**
   * Stable id base for generated copies: copy `k` is `${idPrefix}-${k}`.
   * The generated id must fit the 128-character stable-id limit.
   */
  idPrefix: string
  /**
   * Unsigned 32-bit mulberry32 seed: a safe integer in
   * 0..{@link MAX_SCATTER_SEED}. Same seed, same placements.
   */
  seed: number
  /** Parent-local inclusive bounds every copy origin is sampled within. */
  bounds: ScatterBounds
  /**
   * Number of NEW copies to create: a safe integer in the inclusive range
   * MIN_EXPANSION_STEPS..MAX_EXPANSION_STEPS_PER_COMMAND (1..256). The
   * source is untouched and uncounted.
   */
  count: number
  /**
   * Inclusive sampled rotation-angle range in degrees, both ends within
   * ±{@link MAX_SCATTER_ROTATION_DEGREES}. Defaults to {min: 0, max: 360}.
   */
  rotationDegrees?: ScatterScalarRange
  /**
   * Inclusive sampled uniform-scale range with 0 < min <= max; the scalar
   * multiplies the source scale. Defaults to {min: 1, max: 1}.
   */
  scaleRange?: ScatterScalarRange
  /** Parent-local exclusion boxes (at most 32); samples inside are resampled. */
  exclusions?: ScatterBounds[]
}

/**
 * Create one editable open tubular arc: a circular tube swept along an
 * arc in the XZ plane about +Y, as a single part (not a chain of
 * primitives).
 *
 * Placement follows `add-part` exactly: `position` is required,
 * `rotation` defaults to identity, `scale` to unit, and `name`,
 * `baseColor` and `parentGroupId` are optional. The new part receives a
 * deterministic stable id derived exactly as add-part does
 * (`part-arc-r{baseRevision}-{index}`, deterministically collision
 * suffixed); vertex ids are `${partId}-vertex-ring-{i}-{j}` plus cap
 * centres `${partId}-vertex-cap-start|end`, and face ids are
 * `${partId}-face-side-{i}-{j}` plus cap fans
 * `${partId}-face-cap-start|end-{j}`.
 *
 * Geometry: ring angle 0 is +X and increasing angle goes toward +Z;
 * ring centres sit on `radius` at θi = spanDegrees*i/arcSegments.
 * Cross-section vertex j sits at centre + tubeRadius*(cos φj * radial +
 * sin φj * +Y), φj = 2πj/tubeSegments, radial = (cos θ, 0, sin θ), so
 * j=0 is outermost. Partial arcs (|span| < 360) have arcSegments+1
 * rings including both endpoints; complete ±360 arcs weld the seam
 * (arcSegments rings, wrap quads, no caps). `caps` (default true) adds
 * fan caps at each open end of a partial arc; false leaves holes.
 * `smoothShading` (default flat) tags side quads smooth, caps flat.
 * Faces: arcSegments*tubeSegments side quads (+ 2*tubeSegments cap
 * triangles when capped partial). Vertices: rings*tubeSegments
 * (+ 2 cap centres). Generation is preflighted against the shared
 * expansion budgets before anything is created.
 */
export interface CreateArcCommand {
  type: 'create-arc'
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the legacy
   * generated id (`part-arc-r{baseRevision}-{index}`).
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to "Arc". */
  name?: string
  /** Optional solid RGBA base colour for every face. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Centreline radius from the +Y axis: finite, > 0. */
  radius: number
  /** Tube cross-section radius: finite, > 0 and < radius. */
  tubeRadius: number
  /** Signed sweep, non-zero, |spanDegrees| <= 360. */
  spanDegrees: number
  /** Arc intervals: integer 1..256. */
  arcSegments: number
  /** Cross-section sides: integer 3..64. */
  tubeSegments: number
  /** Fan caps at partial ends; defaults to true. Ignored at ±360. */
  caps?: boolean
  /** Smooth side quads (caps flat); defaults to flat. */
  smoothShading?: boolean
}

/**
 * Create one editable parametric solid through the strict `shape`
 * discriminator (D03 superellipsoid; D04 capsule, dome, ogive and
 * frustum; D05 rounded-box and corner-wedge).
 *
 * Placement follows `add-part` exactly; the part id is deterministic
 * (`part-shape-r{baseRevision}-{index}`) unless a caller-supplied
 * `partId` is given, and element ids derive from it through the
 * generated-mesh builder (`${partId}-vN` / `${partId}-fN`).
 *
 * Superellipsoid geometry: latitude phi in `rings` intervals from -90 to
 * 90 degrees, longitude theta in `segments` intervals (0 at +Z, x = sin /
 * z = cos as the stock sphere). With half-dimensions a = width/2,
 * b = depth/2, c = height/2 and signed powers sp(v, e) = sign(v)|v|^e:
 * x = a·sp(cos phi, latitudeExponent)·sp(sin theta, longitudeExponent),
 * z = b·sp(cos phi, latitudeExponent)·sp(cos theta, longitudeExponent),
 * y = c·sp(sin phi, latitudeExponent). One shared vertex at each pole,
 * `rings - 1` intermediate rings, triangle pole fans, quad bands, and a
 * modular wrapped seam (no duplicated seam ring). Both exponents at 1
 * (the defaults) yield a plain ellipsoid; below 1 squares the silhouette
 * off. Counts: vertices `2 + (rings - 1) * segments`, faces
 * `rings * segments`.
 *
 * Rounded-box geometry (D05): a width x height XY outline with four
 * independent `cornerRadii` (CCW from the bottom-left corner; radius 0
 * emits one sharp corner), each rounded corner sampled in `cornerSteps`
 * arc intervals between its tangent points with shared tangent endpoints
 * emitted once (adjacent radii summing beyond their shared edge reject),
 * extruded along Z by `depth` and centred on the origin: two contour
 * rings, side quads and one ngon cap per end. Counts: vertices
 * `2 * loopPoints`, faces `loopPoints + 2`.
 *
 * Corner-wedge geometry (D05): a width x depth footprint centred on the
 * origin whose four corners rise `cornerHeights` (CCW in XZ from
 * (-width/2, -depth/2)) above a base plane at local y = 0 — `height` is
 * forbidden for this variant. Planar trapezoid sides and a bottom quad;
 * the top is one quad when all heights are equal, otherwise two triangles
 * split along the first-to-third diagonal (corners 0-2). Counts: 8
 * vertices, 6 faces (equal heights) or 7 (unequal).
 *
 * Axial variants (D04) revolve a compiled `(radius, height)` profile
 * about +Y through the lathe core, centred on the origin
 * (`y` in `[-height/2, height/2]`; `width`/`depth` forbidden): `capsule`
 * joins two hemispherical ends of independent `bottomRadius`/`topRadius`
 * (each `steps` arc intervals, tangency samples emitted once) with a
 * straight section — the residual body `height - bottomRadius -
 * topRadius` must be positive — and has one pole at each end and no caps;
 * `dome` is a half ellipse over `steps` intervals with one top pole (a
 * single vertex, never a zero-area closing ring) and a flat bottom cap;
 * `ogive` uses `r(t) = radius*(1 - t^2)` over `steps` intervals with one
 * top pole and a flat bottom cap; `frustum` is the straight two-point
 * profile with flat caps at both ends (distinct -Y/+Y normals) and no
 * `steps`. Counts are the lathe-core counts (`countLatheGeometry` on the
 * compiled profile: one `segments` ring per non-pole point plus poles
 * and cap centres; `segments` faces per band plus per cap).
 *
 * Airfoil (D06) lofts a sampled section through the shared capped loft
 * core along +Z, span centred on the origin (`width`/`depth`/`height`
 * forbidden): `segments` intervals (4..15) at `x = t*chord` with centre
 * `4*camber*t*(1-t)` and half-thickness `0.5*thickness*sin(pi*t)`; the two
 * surfaces share one leading-edge and one trailing-edge vertex, giving a
 * CCW loop of `2*segments` points; root at `z = -span/2`, tip at
 * `z = +span/2` scaled by `tipScale` about the chord midpoint
 * `(chord/2, 0)`. Counts: vertices `4*segments`, faces
 * `2*segments + 2`, corners `12*segments`.
 *
 * Helix (D07) sweeps a circular section through the shared sweep core
 * along `[radius*cos a, pitch*a/(2*pi), radius*sin a]`, `a` in
 * `steps` intervals from 0 to `2*pi*turns` (`width`/`depth`/`height`
 * forbidden): angular order always increases with `a` and the signed
 * nonzero `pitch` alone sets the handedness (positive rises, negative
 * descends). `steps` (3..63) samples `steps + 1` rings at independent
 * heights with at least four intervals per turn; `segments` (3..32)
 * is the CCW circular section point count. The path stays open — even
 * at integer turns the endpoint rings are distinct (heights 0 and
 * `pitch*turns`) and each end carries an ngon cap. Complete and
 * partial tori remain `create-arc` commands (a 360-degree span welds
 * the seam, no caps), not helix settings. Counts: vertices
 * `(steps+1)*segments`, faces `2*steps*segments + 2` (warped band
 * quads split along the first-to-third diagonal), corners
 * `segments*(6*steps + 2)`.
 *
 * Annular sector (D08) builds concentric stations about +Y (angle 0
 * at +X toward +Z) with the height centred on the origin: four shared
 * corners per station (bottom/top x inner/outer) serve the top,
 * bottom, inner-wall and outer-wall quads of neighbouring intervals.
 * Requires `0 < innerRadius < outerRadius` and `0 < spanDegrees <=
 * 360` (`width`/`depth` forbidden). A partial span keeps
 * `segments + 1` stations and closes both radial ends; a 360-degree
 * span welds by index (`segments` stations, no duplicated seam ring,
 * no coincident end caps). Faces wind outward — the inner wall faces
 * the cavity. Counts: vertices `4 * stations`, faces
 * `4 * segments + 2` (partial) or `4 * segments` (full), corners
 * `16 * segments + 8` or `16 * segments`.
 *
 * `smoothShading` (default flat) tags every face smooth for the
 * superellipsoid and corner-wedge variants, and only the side/band faces
 * (caps flat) for the rounded box, the axial variants, the airfoil,
 * the helix and the annular sector (top/bottom/walls only there).
 * Generation is
 * preflighted from arithmetic counts against the shared expansion
 * budgets before anything is allocated.
 */
export interface CreateShapeCommand {
  type: 'create-shape'
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the generated
   * id (`part-shape-r{baseRevision}-{index}`).
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /**
   * Optional display name; defaults per variant ("Superellipsoid",
   * "Rounded Box", "Corner Wedge", "Capsule", "Dome", "Ogive", "Frustum",
   * "Airfoil", "Helix", "Annular Sector").
   */
  name?: string
  /** Optional solid RGBA base colour for every face. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Strict shape discriminator. */
  shape: 'superellipsoid' | 'rounded-box' | 'corner-wedge' | 'capsule' | 'dome' | 'ogive' | 'frustum' | 'airfoil' | 'helix' | 'annular-sector'
  /**
   * Full X extent: finite, > 0. Required for `superellipsoid`,
   * `rounded-box` and `corner-wedge`; forbidden for the axial variants,
   * `airfoil` (which uses `chord`), `helix` (which uses `radius`) and
   * `annular-sector` (which uses radii).
   */
  width?: number
  /**
   * Full Y extent: finite, > 0. Required for `superellipsoid`
   * (pole-to-pole), `rounded-box` (outline height), every axial
   * variant (centred height; capsule additionally requires
   * `height > bottomRadius + topRadius`) and `annular-sector`
   * (centred plate height); forbidden for `corner-wedge`,
   * `airfoil` (which uses `thickness`/`camber`) and `helix` (which rises
   * by `pitch`).
   */
  height?: number
  /**
   * Full Z extent: finite, > 0. Required for `superellipsoid`,
   * `rounded-box` and `corner-wedge`; forbidden for the axial variants,
   * `airfoil` (which uses `span`), `helix` (which winds about +Y) and
   * `annular-sector` (which uses radii).
   */
  depth?: number
  /** Vertical signed-power roundness in [0.25, 4]; defaults to 1. */
  latitudeExponent?: number
  /** Horizontal signed-power roundness in [0.25, 4]; defaults to 1. */
  longitudeExponent?: number
  /**
   * Longitude intervals around +Y: integer 3..32 (`superellipsoid` and
   * the axial variants); chord sampling intervals per surface: integer
   * 4..15 (`airfoil`); circular section points: integer 3..32
   * (`helix`); angular intervals: integer 1..256 with each interval
   * strictly below 180 degrees (`annular-sector`).
   */
  segments?: number
  /** Latitude intervals pole-to-pole: integer 2..64 (`superellipsoid` only). */
  rings?: number
  /**
   * Base radius: finite, > 0 (`dome` half-ellipse base, `ogive` base of
   * `r(t) = radius*(1 - t^2)`); helix centreline radius from the +Y
   * axis (`helix` only).
   */
  radius?: number
  /**
   * Bottom end radius: finite, > 0, checked independently (`capsule`
   * bottom hemisphere, `frustum` bottom cap).
   */
  bottomRadius?: number
  /**
   * Top end radius: finite, > 0, checked independently (`capsule` top
   * hemisphere, `frustum` top cap).
   */
  topRadius?: number
  /**
   * Arc intervals per curved profile: integer 2..24 (`capsule` per end,
   * `dome`, `ogive`; forbidden for `frustum`); centreline sampling
   * intervals: integer 3..63 with at least four per turn (`helix`).
   */
  steps?: number
  /**
   * Rounded-box corner radii: exactly four finite numbers >= 0, CCW from
   * the bottom-left corner (`rounded-box` only).
   */
  cornerRadii?: number[]
  /**
   * Rounded-box arc intervals per corner: integer 1..6
   * (`rounded-box` only).
   */
  cornerSteps?: number
  /**
   * Corner-wedge heights above the y = 0 base: exactly four finite
   * numbers > 0, CCW in XZ from (-width/2, -depth/2) (`corner-wedge` only).
   */
  cornerHeights?: number[]
  /**
   * Airfoil chord length along +X from the leading edge: finite, > 0
   * (`airfoil` only).
   */
  chord?: number
  /**
   * Airfoil maximum (centre) thickness: finite, > 0 (`airfoil` only).
   */
  thickness?: number
  /**
   * Signed airfoil camber (centre-line height at mid-chord): finite, any
   * sign, 0 is symmetric (`airfoil` only).
   */
  camber?: number
  /**
   * Airfoil span along +Z, centred on the origin: finite, > 0
   * (`airfoil` only).
   */
  span?: number
  /**
   * Airfoil tip section scale about the chord midpoint: finite, > 0
   * (`airfoil` only).
   */
  tipScale?: number
  /**
   * Helix signed height gain per turn: finite and nonzero, any sign
   * (sign alone sets handedness) (`helix` only).
   */
  pitch?: number
  /**
   * Helix turns along the centreline: finite, > 0 (fractional turns
   * allowed) (`helix` only).
   */
  turns?: number
  /**
   * Helix circular section radius: finite, > 0 (`helix` only).
   */
  tubeRadius?: number
  /**
   * Annular-sector bore (inner) radius: finite, > 0 and strictly less
   * than `outerRadius` (`annular-sector` only).
   */
  innerRadius?: number
  /**
   * Annular-sector outer radius: finite, > 0 and strictly greater
   * than `innerRadius` (`annular-sector` only).
   */
  outerRadius?: number
  /**
   * Annular-sector angular span in degrees: finite, `0 < span <= 360`;
   * 360 welds the ring with no end caps (`annular-sector` only).
   */
  spanDegrees?: number
  /**
   * Annular-sector optional bounded simple radial/axial contour: 3..32
   * `{radial, axial}` points normalized to the existing radii and height
   * (radial 0 = `innerRadius`, 1 = `outerRadius`; axial 0 = `-height/2`,
   * 1 = `+height/2`). Omitted keeps the rectangular cross-section
   * byte-identical; clockwise input is reversed to canonical
   * counter-clockwise order (`annular-sector` only).
   */
  contour?: Array<{ radial: number; axial: number }>
  /**
   * Persist an annular recipe beside the resolved geometry
   * (`annular-sector` only, VUB.4); defaults to false. When true the
   * part id, generator dimensions, owned ids and geometry signature are
   * stored so `update-annular-recipe` can regenerate it and `bake-recipe`
   * can drop ownership. Other variants reject the field.
   */
  recipe?: boolean
  /**
   * Smooth faces (every face; rounded-box/axial/airfoil/helix/
   * annular-sector sides and bands only, caps flat); defaults to flat.
   */
  smoothShading?: boolean
}

/**
 * Regenerate one persisted annular recipe in place with changed dimensions
 * (VUB.4). Omitted fields keep the stored recipe value. The part id,
 * transform, parent, pivot, extras, authored keys and compatible face paint
 * are preserved; a stale signature or a mapped face dropped by the new
 * topology rejects before any rewrite.
 */
export interface UpdateAnnularRecipeCommand {
  type: 'update-annular-recipe'
  /** Exact stored id of a part that owns an annular recipe. */
  partId: string
  /** Replacement bore radius: finite, > 0 and < outerRadius. */
  innerRadius?: number
  /** Replacement outer radius: finite, > innerRadius. */
  outerRadius?: number
  /** Replacement full height along +Y: finite, > 0. */
  height?: number
  /** Replacement angular span in (0, 360] degrees. */
  spanDegrees?: number
  /** Replacement angular intervals: safe integer 1-256, each < 180 degrees. */
  segments?: number
  /** Replacement normalized radial/axial contour (canonicalized). */
  contour?: Array<{ radial: number; axial: number }>
}

/**
 * Regenerate one persisted longitudinal-loft recipe in place with changed
 * parameters. Omitted fields keep the stored recipe value. Matching
 * topology and stable ids are required: topology-changing overrides reject
 * with corrective guidance. The part id, transform, parent, pivot, extras,
 * authored keys and compatible face paint are preserved; artist drift or
 * incompatible mappings reject before any rewrite.
 */
export interface UpdateLongitudinalLoftCommand {
  type: 'update-longitudinal-loft'
  /** Exact stored id of a part that owns a longitudinal-loft recipe. */
  partId: string
  /** Replacement parametric station list (same topology count). */
  stations?: ParametricStationInput[]
  /** Replacement ring segments (must match stored topology). */
  segments?: number
  /** Replacement loft axis. */
  axis?: ParametricLoftAxis
  /** Replacement interpolation mode. */
  interpolation?: ParametricLoftInterpolationMode
  /** Replacement per-gap subdivisions (total intervals must match). */
  subdivisions?: number | number[]
  /** Replacement flat-cap flag (must match stored topology). */
  caps?: boolean
  /** Replacement side shading opt-in. */
  smoothShading?: boolean
}

/**
 * Drop one persisted recipe while keeping its resolved geometry exactly
 * (VUB.4). The part id, every mesh element, appearance, transform and keyed
 * track survive; only recipe ownership is removed. One undo restores it.
 */
export interface BakeRecipeCommand {
  type: 'bake-recipe'
  /** Exact stored id of a part that owns an annular recipe. */
  partId?: string
  /** Exact stored id of a group that owns a radial-assembly recipe. */
  sourceGroupId?: string
}

/**
 * Create one editable parametric surface by sampling a rectangular
 * control net (S01), rows then columns, with the D02 profile helpers.
 *
 * Placement follows `add-part` exactly; the part id is deterministic
 * (`part-surface-r{baseRevision}-{index}`) unless a caller-supplied
 * `partId` is given, and element ids derive from it through the
 * generated-mesh builder (`${partId}-vN` / `${partId}-fN`).
 *
 * `points[u][v]` holds 2-32 finite triples per axis, every row the same
 * length. `uSegments`/`vSegments` are 1-256 sample intervals per axis:
 * an open axis has segments+1 samples (both endpoints retained), a
 * wrapped axis (`wrapU`/`wrapV`, needing at least 3 controls and 3
 * samples) has segments samples and joins by index modulo the sample
 * counts — one seam, no duplicated seam ring. `interpolation` is
 * `linear` (piecewise bilinear, the default) or `catmull-rom`
 * (tensor-product cubic Hermite). Cells wind in increasing U then V;
 * planar cells stay native quads, nonplanar cells split along the
 * first-to-third diagonal. Worst-case counts (samples, cells, 2 faces
 * and 6 corners per cell) are preflighted before interpolation;
 * collapsed cells reject as `collapsed-surface-cell` and reversed
 * bow-tie cells as `reversed-surface-cell` on `points`.
 */
export interface CreateSurfaceCommand {
  type: 'create-surface'
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the generated
   * id (`part-surface-r{baseRevision}-{index}`).
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to "Surface". */
  name?: string
  /** Optional solid RGBA base colour for every face. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Rectangular control net indexed `points[u][v]` of finite triples. */
  points: [number, number, number][][]
  /** Sample intervals along U: integer 1..256 (>= 3 when wrapU). */
  uSegments: number
  /** Sample intervals along V: integer 1..256 (>= 3 when wrapV). */
  vSegments: number
  /** Join U by index modulo the sample count; defaults to open. */
  wrapU?: boolean
  /** Join V by index modulo the sample count; defaults to open. */
  wrapV?: boolean
  /** `linear` or `catmull-rom`; defaults to `linear`. */
  interpolation?: 'linear' | 'catmull-rom'
  /** Tags every face smooth when true; defaults to flat. */
  smoothShading?: boolean
}

/**
 * Create one pair of mirrored control-surface parts under owned static
 * attachment groups bound to a normalized station of an editable
 * longitudinal-loft hull. Persists a `paired-control-surfaces` recipe so
 * `update-longitudinal-loft` recomputes only the mount transforms.
 */
export interface CreatePairedControlSurfacesCommand {
  type: 'create-paired-control-surfaces'
  /** Existing part that owns a persisted longitudinal-loft recipe. */
  hullPartId: string
  /** Normalized station in the inclusive 0..1 range along the hull span. */
  station: number
  /**
   * Hull-local offset: cross-section components are fractions of the sampled
   * station half-width/half-height; the loft-axis component is metres.
   */
  offset: Vec3
  /** Hull-local mirror plane normal; defaults to a cross-section axis. */
  mirrorAxis?: 'x' | 'y' | 'z'
  /** Hull-local mounting basis rotation; defaults to identity. */
  mountingBasis?: Quaternion
  /** Stable id base for the generated root, mounts and surface parts. */
  idPrefix: string
  /** Optional parent group; defaults to the hull part's parent. */
  parentGroupId?: string | null
  /** Optional display name base; defaults to "Paired Control Surfaces". */
  name?: string
  /** Optional solid RGBA base colour for every generated face. */
  baseColor?: Rgba
  /** Optional positive local scale for both generated surface parts. */
  scale?: Vec3
  /** Rectangular starboard control net points[u][v] of finite triples. */
  points: [number, number, number][][]
  /** Sample intervals along U: integer 1..256 (>= 3 when wrapU). */
  uSegments: number
  /** Sample intervals along V: integer 1..256 (>= 3 when wrapV). */
  vSegments: number
  /** Join U by index modulo the sample count; defaults to open. */
  wrapU?: boolean
  /** Join V by index modulo the sample count; defaults to open. */
  wrapV?: boolean
  /** `linear` or `catmull-rom`; defaults to `linear`. */
  interpolation?: 'linear' | 'catmull-rom'
  /** Tags every face smooth when true; defaults to flat. */
  smoothShading?: boolean
}

/**
 * Create one editable lathed part: a `(radius, height)` profile polyline
 * revolved about local +Y through the part origin, as a single part.
 *
 * Placement follows `add-part` exactly; the part id is deterministic
 * (`part-lathe-r{baseRevision}-{index}`), vertex ids are
 * `${partId}-vertex-ring-{point}-{j}` plus poles/cap centres, face ids
 * `${partId}-face-band-{band}-{j}` plus closure fans.
 *
 * Geometry: ring vertex j at angle θj = 2πj/segments (0 = +X toward +Z)
 * is `(r·cos θj, height, r·sin θj)`; the seam is welded. Each consecutive
 * profile pair is a band of `segments` faces (quads, or pole-fan triangles
 * when an end is an axis pole). `radius == 0` is allowed only as the first
 * and/or last point. `closed` (default false) fan-caps open ends at
 * radius > 0 to axis centres; pole ends stay pole-closed. Winding follows
 * the profile direction — reversing the profile reverses facing.
 * `smoothShading` (default flat) tags band faces smooth, caps flat.
 * Generation is preflighted against the shared expansion budgets.
 */
export interface LatheProfileCommand {
  type: 'lathe-profile'
  replaceExisting?: boolean
  bandColors?: Rgba[]
  copies?: number
  spacing?: Vec3
  heightVariation?: number
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the legacy
   * generated id (`part-lathe-r{baseRevision}-{index}`).
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to "Lathe". */
  name?: string
  /** Optional solid RGBA base colour for every face. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Open `(radius, height)` polyline, 2..64 points; see class doc. */
  profile: LatheProfilePoint[]
  /** Angular intervals around +Y: integer 3..256. */
  segments: number
  /** Fan-cap open ends at radius > 0; defaults to false. Ignored at poles. */
  closed?: boolean
  /** Smooth band faces (closure caps flat); defaults to flat. */
  smoothShading?: boolean
}

/**
 * Create one editable swept part: a 2D cross-section polygon swept along
 * a bounded 3D polyline path, as a single part.
 *
 * Placement follows `add-part` exactly; the part id is deterministic
 * (`part-sweep-r{baseRevision}-{index}`), vertex ids are
 * `${partId}-vertex-ring-{point}-{j}`, face ids
 * `${partId}-face-band-{segment}-{j}` plus cap ngons
 * `-face-cap-start|end`.
 *
 * Geometry: one ring per path point, shared between adjacent bands;
 * ring vertex j is `path[i] + section[j].x * N_i + section[j].y * B_i`
 * under deterministic parallel-transport frames (ring tangent = end
 * segment direction or interior bisector; initial normal from the
 * least-aligned world axis; binormal = normal x tangent; shortest-arc
 * transport, re-orthonormalized). `closed` (default false) wraps the
 * band last -> first with the closure twist distributed linearly and
 * ignores caps; a closed path needs >= 3 points and must not repeat its
 * first point. `caps` (default true) adds one coplanar ngon per open
 * end. Section orientation defines facing: CCW (positive signed area)
 * faces outward. `smoothShading` (default flat) tags band faces smooth.
 * Generation is preflighted against the shared expansion budgets.
 */
/**
 * One planar outline extruded as a two-station straight sweep (G04):
 * the outline ring at the origin plus an identical ring translated by
 * `offset`, capped at both ends (sweep builder semantics).
 */
/**
 * Bounded inset plates from one convex planar quad face (G05): the
 * source part is preserved and a new output group holds rows×columns
 * independent raised plates (bilinear inset corners, normal raise).
 */
/**
 * Copies of one detail part placed flush around a faceted cylinder
 * (G07): one copy per qualifying side facet whose center angle falls
 * in the sweep, pivot at the facet center (+ axial offset), local +Y
 * aligned to the outward facet normal.
 */
export interface WrapAroundCommand {
  type: 'wrap-around'
  /** Exact stored id of the detail part to copy. */
  detailPartId: string
  /** Exact stored id of the faceted cylinder target part. */
  cylinderPartId: string
  /** Stable id base for copies: copy k is `${idPrefix}-${k}`. */
  idPrefix: string
  /** Display name base for copies; defaults to the detail name. */
  name?: string
  /** Angular range start around the cylinder Y axis in degrees. */
  startAngleDegrees: number
  /** Angular sweep in degrees, finite in (0, 360]. */
  sweepDegrees: number
  /** Offset along the cylinder axis added to each placement; defaults to 0. */
  axialOffset?: number
}

export interface PanelizeQuadCommand {
  type: 'panelize-quad'
  /** Exact stored id of an existing part (the preserved source). */
  partId: string
  /** Exact stored id of a four-corner face on that part. */
  faceId: string
  /** Stable id for the new output group; must be unused. */
  groupId: string
  /** Display name for the output group; defaults to "Panels". */
  groupName?: string
  /** Grid rows along the quad second parameter, integer 1..64. */
  rows: number
  /** Grid columns along the quad first parameter, integer 1..64. */
  columns: number
  /** Cell inset gap as a fraction of the cell, finite in [0, 0.5). */
  gap: number
  /** Plate raise along the quad normal, finite and >= 0. */
  thickness: number
}

export interface ExtrudeProfileCommand {
  type: 'extrude-profile'
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the legacy
   * generated id (`part-extrude-r{baseRevision}-{index}`).
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to "Extrusion". */
  name?: string
  /** Optional solid RGBA base colour for every face. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Simple 2D outline polygon, 3..32 points; see declaration. */
  outline: SweepSectionPoint[]
  /** Straight extrusion vector in part-local units; finite and nonzero. */
  offset: Vec3
  /**
   * Optional local section-axis hint (VUB.2): builder-space direction the
   * outline +x axis points along at the origin ring, projected onto the
   * plane perpendicular to `offset` and normalized; binormal stays
   * `normal x offset`. Omitted keeps the legacy least-aligned-world-axis
   * frame exactly.
   */
  sectionAxis?: Vec3
  /** Smooth band faces (cap ngons flat); defaults to flat. */
  smoothShading?: boolean
}

export interface SweepProfileCommand {
  type: 'sweep-profile'
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the legacy
   * generated id (`part-sweep-r{baseRevision}-{index}`).
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to "Sweep". */
  name?: string
  /** Optional solid RGBA base colour for every face. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Centreline polyline, 2..64 points (3..64 closed); see class doc. */
  path: Vec3[]
  /**
   * Optional Catmull-Rom path sampling (S04): only `"catmull-rom"`,
   * required together with `steps`, open paths only in v1. Omitted
   * (with `steps`) keeps the legacy polyline exactly.
   */
  pathInterpolation?: SweepPathInterpolationMode
  /**
   * Optional arc-spaced intervals along the Catmull-Rom path (S04):
   * safe integer 1..63 (steps+1 rings), required together with
   * `pathInterpolation`.
   */
  steps?: number
  /** Simple cross-section polygon, 3..32 points; see class doc. */
  section: SweepSectionPoint[]
  /**
   * Optional local section-axis hint (VUB.2): builder-space direction the
   * section +x (normal) axis points along at the first ring, projected
   * onto the initial tangent plane and normalized; the binormal follows
   * the existing `normal x tangent` handedness and the basis transports
   * along the path. Omitted keeps the legacy frame exactly.
   */
  sectionAxis?: Vec3
  /** Wrap the band into a welded loop; defaults to false. */
  closed?: boolean
  /** Ngon-cap open ends; defaults to true. Ignored when closed. */
  caps?: boolean
  /** Smooth band faces (cap ngons flat); defaults to flat. */
  smoothShading?: boolean
}

/**
 * Create one editable lofted part: a tapered body through corresponding
 * profile rings at strictly increasing local z, as a single part.
 *
 * Placement follows `add-part` exactly; the part id is deterministic
 * (`part-loft-r{baseRevision}-{index}`), vertex ids are
 * `${partId}-vertex-ring-{station}-{j}`, face ids
 * `${partId}-face-band-{segment}-{j}` plus cap ngons
 * `-face-cap-start|end`. Ring vertex j at station i is
 * `(points[j].x, points[j].y, z_i)`. Every station carries the same
 * 3..32 points (no resampling), each station is a simple CCW polygon,
 * and z strictly increases. `caps` (default true) adds one coplanar
 * ngon per end (start normal -Z, end +Z). Band quads face outward for
 * CCW stations and split along the (i,j)-(i+1,j+1) diagonal at export.
 * Cross-station self-intersection is NOT detected (see LoftStation).
 * Generation is preflighted against the shared expansion budgets.
 *
 * Parametric variant (S02, `profileMode: 'parametric'`): 2-32 authored
 * ellipse/superellipse sections at strictly increasing `at`, sampled
 * into `segments` (3-32) section-plane points per ring (signed powers,
 * distinct upper/lower half-heights, degree rotation and offsets after
 * loop sampling) and interpolated by corresponding points along
 * `axis` (default z) with D02 `interpolation` at an explicit per-gap
 * `subdivisions` density (total intervals 1-256), so five authored
 * sections yield 49 rings without raising the legacy explicit-station
 * limit. Dimensions are checked again after interpolation. The part is
 * built through the generated-mesh gate (`${partId}-vN`/`-fN` ids, S01
 * cell joiner); caps are flat, `smoothShading` tags sides only.
 *
 * Outline variant (S03, `profileMode: 'outline'`): 2-32 authored
 * custom CCW outlines (perimeter-resampled to `segments` starting at
 * authored point 0, the stable seam) and/or rounded rectangles (four
 * D05 corner radii, equal samples per corner, `segments` divisible by
 * 4), blended by corresponding points along `axis` with the same
 * subdivisions schedule. Ends are explicit via `capStart`/`capEnd`
 * (`flat` default ngon, `open`, `{type:'point', depth}` single pole,
 * `{type:'round', depth, steps}` quarter-ellipse rings to one shared
 * pole; depths positive outward along the end axis). The legacy
 * `caps` boolean rejects in outline mode, and `capStart`/`capEnd`
 * reject in legacy/parametric modes.
 */
export interface LoftProfileCommand {
  type: 'loft-profile'
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the legacy
   * generated id (`part-loft-r{baseRevision}-{index}`), so a named loft
   * can be transformed by the next command in the same batch.
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to "Loft". */
  name?: string
  /** Optional solid RGBA base colour for every face. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /**
   * Station variant discriminator (S02/S03). Absent keeps the legacy
   * explicit stations exactly; `'parametric'` selects the parametric
   * stations interpolated along the loft; `'outline'` selects the
   * outline stations (custom CCW loops / rounded rectangles) with
   * explicit capStart/capEnd ends (see the fields below).
   */
  profileMode?: 'parametric' | 'outline'
  /** Parametric/outline loft axis; defaults to `z`. Parametric or outline mode only. */
  axis?: ParametricLoftAxis
  /** Ring points per sampled ring, integer 3..32. Parametric/outline mode only (required there). */
  segments?: number
  /** D02 interpolation of corresponding section points; defaults to `linear`. Parametric or outline mode only (outline: no bézier). */
  interpolation?: ParametricLoftInterpolationMode | OutlineLoftInterpolationMode
  /**
   * Sampled intervals per station gap: one positive integer, or one per
   * gap (total 1..256); defaults to 1. Parametric or outline mode only.
   */
  subdivisions?: number | number[]
  /**
   * 2..32 stations in exactly one variant: legacy `{z, points}` with
   * strictly increasing z (default), parametric
   * {@link ParametricStationInput} records when `profileMode` is
   * `'parametric'`, or outline {@link OutlineStationInput} records
   * (custom loops perimeter-resampled from point 0, rounded rectangles
   * with four D05 radii sampled equally per corner) when it is
   * `'outline'`. Mixed records reject.
   */
  stations: LoftStation[] | ParametricStationInput[] | OutlineStationInput[]
  /**
   * Ngon-cap both end stations; defaults to true. Legacy and
   * parametric modes only — outline mode rejects `caps` (use
   * capStart/capEnd; simultaneous forms are an invalid-loft-cap).
   */
  caps?: boolean
  /**
   * Start end treatment (outline mode only): `"flat"` (default ngon),
   * `"open"`, `{type: "point", depth}` (one pole), or
   * `{type: "round", depth, steps}` (quarter-ellipse rings to one
   * shared pole). Depths are positive outward along the end axis.
   */
  capStart?: LoftCapInput
  /** End treatment (outline mode only); mirrors `capStart`. */
  capEnd?: LoftCapInput
  /** Smooth band faces (cap ngons flat); defaults to flat. */
  smoothShading?: boolean
  /**
   * Persist the resolved parametric loft as a longitudinal-loft recipe
   * (parametric mode only): normalized stations/parameters, owned ids and
   * geometry signature are stored so `update-longitudinal-loft` can
   * regenerate it and `bake-recipe` can detach ownership. Defaults false.
   */
  recipe?: boolean
}

/** One face's mapping into an existing texture slot on an {@link AddMeshFaceCommand}. */
export interface AddMeshFaceMappingCommand {
  /** Existing texture id (resolved on the working document; never created). */
  textureId: string
  /** Non-negative integer slot belonging to that texture. */
  slot: number
  /**
   * Finite upper-left `{u, v}` pairs, exactly one per corner in corner
   * order. Stored verbatim; values outside 0-1 tile the texture.
   */
  uvs: Array<{ u: number; v: number }>
}

/** One triangular face of an {@link AddMeshCommand}. */
export interface AddMeshFaceCommand {
  /** Exactly three distinct zero-based vertex indices, in winding order. */
  indices: number[]
  /** Optional solid RGBA base colour overriding the mesh `baseColor`. */
  baseColor?: Rgba
  /** Stored only when true; omission/false means flat shading. */
  smoothShading?: boolean
  /**
   * Optional existing named-material id resolved on the working
   * document. A mapped face keeps the binding but shows its texture;
   * a solid face resolves the material colour over `baseColor`.
   */
  materialId?: string
  /** Optional mapping into an existing texture slot; omit for a solid face. */
  mapping?: AddMeshFaceMappingCommand
}

/**
 * Create one editable part from an indexed triangle/loop list.
 *
 * Placement follows `add-part` exactly; the part id is deterministic
 * (`part-mesh-r{baseRevision}-{index}`), vertex ids are `${partId}-v{i}`
 * and face ids `${partId}-f{i}` in input order (the whole prefix is
 * suffix-shifted deterministically when any candidate id is occupied
 * document-wide). `vertices` are part-local finite `[x, y, z]` triples
 * (|component| <= 1,000,000) addressed by zero-based indices; every face
 * carries one ordered loop of 3-32 distinct indices, stored as a single
 * native face with corners preserved in order. The planner
 * counts vertices/faces/corners first (8192 / 4096 / 16384 per mesh),
 * then the shared generated-mesh builder validates geometry and
 * indexed-map topology (no unreferenced vertices, duplicate faces,
 * over-incident or same-direction shared edges, or bow-tie fans;
 * boundary edges and disjoint components are allowed). Faces may bind
 * an existing named material (`materialId`) and/or map into an existing
 * texture slot (`mapping` with one finite UV pair per corner), resolved
 * against the working document in batch order; no texture or material
 * is created implicitly. Generation is preflighted against the shared
 * expansion budgets, charged once.
 */
export interface AddMeshCommand {
  replaceExisting?: boolean
  type: 'add-mesh'
  /** Local pivot position in the parent's space (required, as add-part). */
  position: Vec3
  /**
   * Optional caller-supplied stable id (add-part grammar, D01): unique
   * across parts and groups in the working document; later commands in
   * the batch may target the new part by it. Omitted keeps the legacy
   * generated id (`part-mesh-r{baseRevision}-{index}`).
   */
  partId?: string
  /** Local rotation quaternion; defaults to identity. */
  rotation?: Quaternion
  /** Positive local scale; defaults to unit scale. */
  scale?: Vec3
  /** Optional display name; defaults to "Mesh". */
  name?: string
  /** Optional solid RGBA fallback colour for faces without their own. */
  baseColor?: Rgba
  /** Optional parent group id; null or omitted means the scene root. */
  parentGroupId?: string | null
  /** Part-local vertex triples addressed (zero-based) by face indices. */
  vertices: [number, number, number][]
  /** Loops in winding order; 3-32 indices each, stored as one native face. */
  faces: AddMeshFaceCommand[]
}

/** Inclusive per-part mesh-order face index range for a {@link FaceSelector}. */
export interface FaceIndexRange {
  /** First included face index (0-based, per part). */
  start: number
  /** Last included face index (inclusive); omitted means through the last face. */
  end?: number
}

/** Local-orientation criterion for a {@link FaceSelector}. */
export interface FaceOrientationSelector {
  /** Axis the face's local normal must dominate. */
  axis: 'x' | 'y' | 'z'
  /** Required sign of the dominant normal component. */
  sign: 'positive' | 'negative'
}

/**
 * Reusable bounded face selection, shared by `recolor-faces`,
 * `paint-gradient` and `paint-stripes`. Exactly one form is used:
 *
 * - Explicit: `faceIds` alone (1..MAX_FACE_SELECTOR_IDS stored ids, no
 *   duplicates). Any scope/filter field beside it rejects.
 * - Scoped: any subset of the remaining fields, AND-intersected. At most
 *   one of `groupId`/`partId` (group scope is direct children unless
 *   `includeDescendants` is true, mirroring scoped inspection queries);
 *   `faceIndexRange` filters per-part mesh-order indices (inclusive,
 *   clamped to existing faces); `orientation` keeps faces whose LOCAL
 *   (part-space, pre-transform) Newell normal's dominant axis (largest
 *   absolute component; ties keep the earliest x/y/z axis) is `axis`
 *   with component sign `sign` — degenerate faces with no normal never
 *   match. An empty selector object selects every face in the document.
 *
 * Resolution order is stable: explicit list order verbatim; scoped
 * matches in document part order, then mesh face order.
 */
export interface FaceSelector {
  /** Explicit stored face ids; mutually exclusive with every scope field. */
  faceIds?: string[]
  /** Group scope (an existing group id); mutually exclusive with `partId`. */
  groupId?: string
  /** Part scope (an existing part id); mutually exclusive with `groupId`. */
  partId?: string
  /** Group scopes only: fold in descendant groups. Defaults to false. */
  includeDescendants?: boolean
  /** Inclusive per-part mesh-order index range. */
  faceIndexRange?: FaceIndexRange
  /** Dominant local-normal axis/sign criterion. */
  orientation?: FaceOrientationSelector
}

/**
 * Recolour many faces atomically with existing per-face paint semantics:
 * solid (unmapped) faces take `color` as their `baseColor` exactly as
 * `set-part` recolours them, and mapped faces are filled exactly as
 * `fill-face` fills them (texel centres inside the face UV polygon,
 * clipped to the face's slot; `baseColor` untouched; no paint region is
 * ever allocated). At most MAX_RECOLORED_FACES_PER_COMMAND faces may
 * match. Unknown explicit faces/scopes and any locked matched part
 * reject the whole batch untouched; an empty match is a no-op.
 */
export interface RecolorFacesCommand {
  type: 'recolor-faces'
  /** Bounded selector naming the faces to recolour. */
  selector: FaceSelector
  /** Integer sRGB paint colour with alpha, each channel 0-255. */
  color: Rgba
}

export interface RemapSolidPaletteCommand {
  type: 'remap-solid-palette'
  selector: { partId: string; faceIndexRange?: FaceIndexRange }
  mappings: Array<{ from: Rgba; to: Rgba }>
}

/**
 * One `paint-gradient` stop: a parameter offset in [0,1] and its exact
 * RGBA colour. Stops are strictly increasing in offset.
 */
export interface GradientStop {
  /** Finite offset in [0,1]; strictly greater than the previous stop. */
  offset: number
  /** Integer sRGB paint colour with alpha, each channel 0-255. */
  color: Rgba
}

/**
 * Paint a per-face faceted gradient over the selected faces.
 *
 * Parameter space (part-local, per part): each matched face's centroid
 * (arithmetic mean of its corner vertex positions in part-local mesh
 * space) is projected onto the normalized `direction`;
 * `u = (proj - min) / (max - min)` uses only that part's matched faces
 * (zero extent — including a single face — gives `u = 0.5` for every
 * matched face of the part). Normalization is per part, so neighbouring
 * parts can seam at their boundary; reversing `direction` maps
 * `u` to `1 - u` exactly. Colour at `u` is piecewise-linear between
 * stops in straight RGBA channels, `Math.round` per channel, clamped
 * to the first/last stop colour outside their offsets.
 *
 * Application is exactly `recolor-faces` per face: solid faces take the
 * computed colour as `baseColor` (no allocation) and mapped faces are
 * filled flat with that one colour through the shared `fill-face` core
 * (slot-clipped UV polygon, `baseColor` untouched). The gradient is
 * therefore faceted per face, never ramped per texel inside a slot.
 * Preflighted and atomic like `recolor-faces` (same matched-face cap,
 * locks and mapped-face validity); any failure paints nothing.
 */
export interface PaintGradientCommand {
  type: 'paint-gradient'
  /** Bounded selector naming the faces to paint. */
  selector: FaceSelector
  /**
   * Part-local gradient axis, normalized in code. Must be a strict
   * finite vec3 with a finite, non-zero norm.
   */
  direction: Vec3
  /**
   * 2..MAX_GRADIENT_STOPS stops with finite offsets in [0,1], strictly
   * increasing.
   */
  stops: GradientStop[]
}

/**
 * Paint repeating flat stripes over the selected faces, in the same
 * per-part part-local parameter space as `paint-gradient`:
 * `stripeIndex = floor((u + phase) / period) mod colors.length`.
 * A `u + phase` landing exactly on a multiple of `period` takes the
 * higher stripe (floor semantics). `period` is in (0,1] in u units;
 * the degenerate period 1 with phase 0 is a single band spanning the
 * whole closed u range, so every face including `u = 1` selects
 * `colors[0]` (the documented exception to the floor advance at the
 * range endpoint). `phase` is in [0,1) and defaults to 0.
 * Application, preflight and no-op
 * semantics are exactly `paint-gradient`/`recolor-faces`.
 */
export interface PaintStripesCommand {
  type: 'paint-stripes'
  /** Bounded selector naming the faces to paint. */
  selector: FaceSelector
  /**
   * Part-local stripe axis, normalized in code. Must be a strict
   * finite vec3 with a finite, non-zero norm.
   */
  direction: Vec3
  /** 2..MAX_STRIPE_COLORS RGBA palette colours, cycled by stripe. */
  colors: Rgba[]
  /** Stripe width in u units: finite, in (0,1]. */
  period: number
  /** Optional finite phase in [0,1); defaults to 0. */
  phase?: number
}

/**
 * Create one named reusable material at a caller-supplied stable id.
 *
 * Faces assigned to the material resolve their solid appearance from its
 * `color`, so a later `update-material` recolours every assigned solid
 * face at once. A duplicate material id rejects with `duplicate-material`.
 */
export interface CreateMaterialCommand {
  type: 'create-material'
  /** New stable material id, unique among the project's materials. */
  materialId: string
  /** Nonblank display name of at most 120 Unicode code points. */
  name: string
  /** Integer sRGB material colour with alpha, each channel 0-255. */
  color: Rgba
  /** Unlit binding (M5); false/null stores absent. */
  unlit?: boolean | null
  /** Linear emissive triple in [0,1] (M5); null/black stores absent. */
  emissive?: [number, number, number] | null
  /** Emission strength multiplier (M05), finite in [0,32]; absent = implicit 1. */
  emissiveStrength?: number | null
  /** Linear map tint triple in [0,1] (M5); null/identity stores absent. */
  mapTint?: [number, number, number] | null
  /** Explicit alpha mode (M5); null = unspecified. */
  alphaMode?: AlphaMode | null
  /** MASK cutoff (M5); only valid with resulting alphaMode MASK. */
  alphaCutoff?: number | null
  /** Physical metallic factor (M02), finite in [0,1]; absent = matte default 0. */
  metallic?: number | null
  /** Physical roughness factor (M02), finite in [0,1]; absent = matte default 1. */
  roughness?: number | null
  /** Explicit sidedness (M12): stored verbatim incl. false; null/absent = unspecified. */
  doubleSided?: boolean | null
}

/**
 * Rename and/or recolour one named material. At least one of `name` or
 * `color` is required; an identical update is a no-op. Unknown material
 * ids reject with `unknown-material`.
 */
export interface UpdateMaterialCommand {
  type: 'update-material'
  /** Exact stored id of an existing material. */
  materialId: string
  /** Replacement nonblank display name of at most 120 code points. */
  name?: string
  /** Replacement integer sRGB material colour. */
  color?: Rgba
  /** Patch unlit (M5): omitted preserves, null/false clears to absent. */
  unlit?: boolean | null
  /** Patch emissive (M5): omitted preserves, null/black clears. */
  emissive?: [number, number, number] | null
  /** Patch emission strength (M05): omitted preserves, null clears to implicit 1. */
  emissiveStrength?: number | null
  /** Patch mapTint (M5): omitted preserves, null/identity clears. */
  mapTint?: [number, number, number] | null
  /** Patch alphaMode (M5): omitted preserves, null returns to unspecified. */
  alphaMode?: AlphaMode | null
  /** Patch alphaCutoff (M5): omitted preserves, null clears (MASK default 0.5). */
  alphaCutoff?: number | null
  /** Patch metallic (M02): omitted preserves, null clears to matte default 0. */
  metallic?: number | null
  /** Patch roughness (M02): omitted preserves, null clears to matte default 1. */
  roughness?: number | null
  /** Patch sidedness (M12): omitted preserves, null clears to unspecified; false stores explicit single-sided. */
  doubleSided?: boolean | null
}

/**
 * Remove one named material. Rejects with `material-in-use` while any
 * face still references it (detach those faces first) and with
 * `unknown-material` for an unknown id.
 */
export interface DeleteMaterialCommand {
  type: 'delete-material'
  /** Exact stored id of an existing material. */
  materialId: string
}

/**
 * Assign one named material to every face matched by the shared bounded
 * selector (solid or mapped), atomically and under the same cap, lock and
 * resolution rules as `recolor-faces`. Appearance precedence then is:
 * mapped texture highest, assigned material colour on solid faces, then
 * each face's own `baseColor`.
 */
export interface AssignMaterialCommand {
  type: 'assign-material'
  /** Bounded selector naming the faces to assign. */
  selector: FaceSelector
  /** Exact stored id of an existing material. */
  materialId: string
}

/**
 * Clear the named-material assignment on every face matched by the shared
 * bounded selector, under the same cap, lock and resolution rules as
 * `assign-material`. Faces without an assignment are unchanged.
 */
export interface DetachMaterialCommand {
  type: 'detach-material'
  /** Bounded selector naming the faces to detach. */
  selector: FaceSelector
}

/**
 * Run the editor Simplify Model seam merge over one scoped part set.
 *
 * Scope mirrors the scoped parts/faces/geometry queries: omit both ids for
 * the whole scene, `partId` for one part, or `groupId` for direct-child
 * parts (`includeDescendants: true` folds in descendant subgroups). At most
 * {@link MAX_SIMPLIFY_PREVIEW_PARTS} parts may be in scope. `previewRevision`
 * is the revision returned by the matching `simplify-preview` query and must
 * equal the batch `baseRevision` (which the envelope already pins to the
 * current revision): an older value is a stale preview, a value ahead of
 * `baseRevision` is invalid. Classification is re-derived deterministically
 * in the working document; a skipped scoped part (hidden, locked,
 * conflicting material assignments, unsupported mesh) rejects the whole
 * batch untouched, while unchanged parts are left alone. The merge never
 * deletes a part. One undo step.
 */
export interface SimplifyPartsCommand {
  type: 'simplify-parts'
  targetRatio?: number
  candidateDigest?: string
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Revision of the simplify preview this apply is pinned to; must equal `baseRevision`. */
  previewRevision: number
}

/**
 * Pack one scoped set of parts into a single editable arbitrary-UV texture
 * sheet without merging any geometry. Scope mirrors `simplify-parts`
 * (omit both ids for the whole scene, `partId` for one part, or `groupId`
 * with optional `includeDescendants`); at most
 * {@link MAX_PACK_PREVIEW_PARTS} parts. Every mapped face keeps its sampled
 * appearance (source footprint pixels are copied 1:1 with clamp-to-edge
 * gutters and translated UVs, so shared footprints stay shared and UV seams
 * stay coincident), every solid face gets an independent projected island,
 * and each remapped face keeps its own slot for independent post-pack paint.
 * Textures still referenced outside the scope keep their exact bytes and a
 * valid owner. STRICT: any scoped part that is hidden, locked, part of a live
 * linked instance, or references a texture with a locked paint layout rejects
 * the whole batch untouched. `previewRevision` is the revision returned by
 * the matching `pack-preview` query and must equal `baseRevision` (an older
 * value rejects with `stale-preview`, one ahead with
 * `invalid-preview-revision`). One undo step.
 */
export interface PackPartsCommand {
  type: 'pack-parts'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Square side for each solid face island; defaults to 32. */
  solidIslandSize?: number
  /** Padding around every copied region and island; defaults to 1. */
  gutter?: number
  /** Revision of the pack preview this apply is pinned to; must equal `baseRevision`. */
  previewRevision: number
}

/**
 * Change the tessellation resolution of eligible round primitives
 * (cylinder, tube, sphere) in place. Part ids, names, parents,
 * transforms, pivots, shading, keys and rig membership survive; the
 * mesh is replaced with fresh builder output at the target segment
 * count (face/vertex ids are regenerated from the part id and are NOT
 * preserved). Eligibility is by rebuild-recognition: parts store no
 * primitive descriptor, so a mesh must deep-equal builder output for
 * its current parameters (geometry, topology, shading flags) with
 * uniform solid paint (any single base colour, which is itself a
 * builder parameter and is preserved) and a uniform material
 * assignment. Scope mirrors `simplify-parts`; at most
 * {@link MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS} parts. STRICT: any
 * skipped scoped part rejects the whole batch untouched naming the
 * first skipped part and reason. Parts already at the target count
 * are untouched no-ops. `previewRevision` rules mirror `simplify-parts`.
 */
export interface SetPrimitiveSegmentsCommand {
  type: 'set-primitive-segments'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Target radial segments: 8, 16 or 32 (the builder's supported set for every round kind). */
  segments: RoundPrimitiveSegments
  /** Revision of the matching primitive-segments preview; must equal `baseRevision`. */
  previewRevision: number
}

export interface LinearArrayCommand {
  type: 'linear-array'
  /** Exact stored id of an existing part (or one created earlier in the batch). */
  partId: string
  /** Parent-local offset added once per step; finite components, zero allowed. */
  offset: Vec3
  /**
   * Total steps including the source step when `includeSource` is true:
   * a safe integer in the inclusive range
   * MIN_EXPANSION_STEPS..MAX_EXPANSION_STEPS_PER_COMMAND (1..256).
   */
  count: number
  /**
   * Stable id base for generated copies: step `k` is `${idPrefix}-${k}`.
   * The generated id must fit the 128-character stable-id limit.
   */
  idPrefix: string
  /**
   * Whether step 0 is the existing source. Defaults to true; false copies
   * start at step 1 and `count` counts only the new copies.
   */
  includeSource?: boolean
}

/** Discriminated union of every accepted V1 command. */
export type EditCommand =
  | AddPartCommand
  | TransformPartCommand
  | CreateGroupCommand
  | ReparentNodeCommand
  | TransformGroupCommand
  | SetWorldTransformCommand
  | RotateGroupCommand
  | RotateNodeCommand
  | AlignAxisCommand
  | LookAtCommand
  | OffsetAlongAxisCommand
  | FitBetweenCommand
  | AttachToNodeCommand
  | PlaceOnFaceCommand
  | DistributeAlongAxisCommand
  | RotateAroundPointCommand
  | ResizePartCommand
  | SetPartCommand
  | BulkEditPartsCommand
  | SetMetadataCommand
  | SetAssetProfileCommand
  | CreateSocketCommand
  | SnapSocketsCommand
  | SaveCameraCommand
  | SetPresentationCommand
  | SetCameraKeyCommand
  | ReplaceCameraKeysCommand
  | MoveCameraKeyCommand
  | DeleteCameraKeyCommand
  | BindCameraCommand
  | DetachCameraCommand
  | SetPivotCommand
  | DeletePartCommand
  | DeleteGroupCommand
  | DuplicatePartCommand
  | FillFaceCommand
  | CreateClipCommand
  | UpdateClipCommand
  | DeleteClipCommand
  | RepeatNodeTracksCommand
  | SetKeyCommand
  | MoveKeyCommand
  | DeleteKeyCommand
  | MakeFacePaintableCommand
  | DrawFaceShapeCommand
  | DrawFaceShapesCommand
  | GenerateHeightFromPaintCommand
  | DrawHeightShapeCommand
  | SetReliefStrengthCommand
  | SetReliefEnabledCommand
  | RemoveReliefCommand
  | PaintPatternCommand
  | IndustrialPanelsCommand
  | SetGroupPivotCommand
  | CaptureSharedRigCommand
  | ClearSharedRigCommand
  | BindSkinCommand
  | SetSkinWeightsCommand
  | BindProceduralChainCommand
  | TransferWeightsCommand
  | ReplaceComponentCommand
  | ExchangeWeightedModuleCommand
  | CloseLoopCommand
  | SetEdgeLengthCommand
  | SetFaceShadingCommand
  | CutFaceCommand
  | BevelEdgeCommand
  | TransformPartsCommand
  | GroupPartsCommand
  | WeldPartsCommand
  | LinearArrayCommand
  | RadialArrayCommand
  | RadialGroupArrayCommand
  | MirrorGroupCommand
  | DuplicateGroupCommand
  | InstanceGroupCommand
  | MakeUniqueCommand
  | RefreshInstancesCommand
  | SetInstanceMaterialOverrideCommand
  | SetInstancePaintOverrideCommand
  | ClearInstancePaintOverrideCommand
  | ScatterPartsCommand
  | CreateArcCommand
  | CreateShapeCommand
  | UpdateAnnularRecipeCommand
  | UpdateLongitudinalLoftCommand
  | BakeRecipeCommand
  | UpdateRadialAssemblyCommand
  | CreateSurfaceCommand
  | CreatePairedControlSurfacesCommand
  | LatheProfileCommand
  | SweepProfileCommand
  | ExtrudeProfileCommand
  | PanelizeQuadCommand
  | WrapAroundCommand
  | LoftProfileCommand
  | AddMeshCommand
  | RecolorFacesCommand
  | RemapSolidPaletteCommand
  | PaintGradientCommand
  | PaintStripesCommand
  | CreateMaterialCommand
  | UpdateMaterialCommand
  | DeleteMaterialCommand
  | AssignMaterialCommand
  | DetachMaterialCommand
  | AnimateRotationCommand
  | AnimateOrbitCommand
  | AnimateOscillateCommand
  | AnimatePulseCommand
  | SimplifyPartsCommand
  | PackPartsCommand
  | SetPrimitiveSegmentsCommand
  | MoveVerticesCommand
  | RandomizeVerticesCommand
  | TaperPartCommand
  | BendPartCommand
  | TwistPartCommand
  | ShearPartCommand
  | SmoothPartCommand
  | DisplacePartCommand
  | SubdividePartCommand
  | ShellPartCommand
  | ConformPartCommand
  | BridgeLoopsCommand
  | ConnectPointsCommand
  | DistributeDetailsCommand
  | DetailPresetCommand
  | PullFaceCommand
  | InsetFaceCommand
  | AlignPartsCommand
  | SetDimensionsCommand
  | CreatePaintSheetCommand
  | AllocateFaceRegionCommand
  | ProjectUvCommand
  | TransformUvCommand
  | SetSheetLayoutCommand

/**
 * A complete edit request. `baseRevision` must equal the inspected project
 * revision at execution time; a mismatch is a stale request.
 */
export interface EditBatchRequest {
  dslVersion: EditDslVersion
  /** Non-negative safe integer revision returned by inspection. */
  baseRevision: number
  /** Optional human-readable purpose for the batch. */
  label?: string
  /**
   * Opt-in compact result, mirroring `includeLibraryEligibility` on clips
   * inspection queries: only literal `true` adds a `compact` block to a
   * successful result. Omitted or `false` keeps the legacy result shape
   * byte-identical; a non-boolean value is `invalid-compact-result`.
   */
  includeCompactResult?: boolean
  /**
   * Optional preview digest (V08): lowercase hex SHA-256 over generation,
   * base revision and the ordered validated commands, as returned by a
   * previewBatch render. Recomputed before commit; a mismatch rejects
   * with `digest-mismatch` and nothing is applied.
   */
  previewDigest?: string
  /** Ordered commands; at least one and at most MAX_BATCH_COMMANDS. */
  commands: EditCommand[]
}

/**
 * One ordered chunk of a bounded transaction envelope. Each chunk keeps the
 * legacy batch bounds and semantics; the transaction shares one working
 * document, revision pin and aggregate expansion/modifier accounting.
 */
export interface EditBatchChunk {
  /** Commands of this chunk, 1 to MAX_BATCH_COMMANDS, in order. */
  commands: EditCommand[]
}

/**
 * A bounded multi-chunk construction committed as exactly one revision and
 * one undo step. Chunks are planned in order on one detached working
 * document, so ids created earlier are visible later and generated ids stay
 * unique across chunk boundaries. Exactly one of `commands` (legacy batch)
 * or `chunks` (this envelope) is accepted by an apply request.
 */
export interface EditBatchTransactionRequest {
  dslVersion: EditDslVersion
  /** Non-negative safe integer revision returned by inspection. */
  baseRevision: number
  /** Optional human-readable purpose for the transaction. */
  label?: string
  /** Opt-in compact result over the whole transaction diff. */
  includeCompactResult?: boolean
  /**
   * Ordered chunks, 1 to MAX_BATCH_CHUNKS. Each chunk holds 1 to
   * MAX_BATCH_COMMANDS commands; every chunk is planned on the shared
   * working document and the whole transaction preflights against the
   * same expansion and modifier-work budgets.
   */
  chunks: EditBatchChunk[]
}

/** Any accepted apply_edits envelope: legacy single batch or transaction. */
export type EditBatchEnvelope =
  | EditBatchRequest
  | EditBatchTransactionRequest

/** Non-negative integer identifying an in-memory project revision. */
export type ProjectRevision = number

/** Stable ids touched by an applied batch. */
export interface EditBatchAffectedIds {
  partIds: string[]
  faceIds: string[]
  /** Stable protected-face counts from remap-solid-palette, when used. */
  paletteSkips?: { mapped: number; materialBound: number; alpha: number; missingSource: number }
  /** Group ids created or edited, or whose child links changed. */
  groupIds?: string[]
  /** Clip ids touched by an animation command, omitted when none changed. */
  clipIds?: string[]
  /** Texture ids changed by a paint command, omitted when none changed. */
  textureIds?: string[]
  /** Material ids created, updated or deleted, omitted when none changed. */
  materialIds?: string[]
  /** Camera ids saved by save-camera or camera edits, omitted when none changed. */
  cameraIds?: string[]
  /**
   * Applied camera key/binding operation receipts (FL8.15), in command order.
   * Present only when camera key or binding commands changed the document.
   */
  cameraEdits?: CameraEditReceipt[]
  /**
   * Vertex ids edited or newly allocated by the discrete modeling commands,
   * in first-effective-command order. Omitted for legacy commands and for
   * batches that changed no vertices; retired bevel endpoints are not
   * reported because they no longer exist.
   */
  vertexIds?: string[]
  /**
   * True only when the committed batch changed or removed the stored
   * Shared Rig declaration, omitted when the declaration is identical
   * before and after. Making a declaration stale without changing its
   * stored definition does not set this flag.
   */
  sharedRigChanged?: boolean
}

/** Per-entity counts of one side of a compact edit-result diff. */
export interface CompactEditBatchCounts {
  partCount: number
  groupCount: number
  faceCount: number
  clipCount: number
}

/**
 * Opt-in concise result of a committed batch, present only when the request
 * set `includeCompactResult: true`. Every count is computed from the actual
 * before/after document diff (never estimated from the commands), so
 * `added - removed` reconciles exactly with the summary totals before the
 * batch and {@link CompactEditBatchResult.totals} after it: a part created
 * and deleted inside one batch appears in neither list and no count. Ids are
 * in document order (created: after-document order; removed: before-document
 * order) and each list is bounded by
 * {@link MAX_COMPACT_RESULT_IDS_PER_LIST} rows and the shared
 * {@link MAX_COMPACT_RESULT_BYTES} budget; `truncated` flags any cap while
 * the counts remain exact.
 */
export interface CompactEditBatchResult {
  /** Revision after the batch committed; same value as the result revision. */
  revision: ProjectRevision
  /** Part ids present after but not before, bounded. */
  createdPartIds: string[]
  /** Group ids present after but not before, bounded. */
  createdGroupIds: string[]
  /** Clip ids present after but not before, bounded. */
  createdClipIds: string[]
  /** Existing part ids modified by this committed step, when journal evidence is available. */
  modifiedPartIds: string[]
  /** Existing group ids modified by this committed step, when journal evidence is available. */
  modifiedGroupIds: string[]
  /** Existing clip ids modified by this committed step, when journal evidence is available. */
  modifiedClipIds: string[]
  /** Part ids present before but not after, bounded. */
  removedPartIds: string[]
  /** Group ids present before but not after, bounded. */
  removedGroupIds: string[]
  /** Clip ids present before but not after, bounded. */
  removedClipIds: string[]
  /** False when the matching committed journal step is unavailable. */
  journalAvailable: boolean
  /** Exact entities added by the applied diff. */
  added: CompactEditBatchCounts
  /** Exact entities removed by the applied diff. */
  removed: CompactEditBatchCounts
  /** Signed after-minus-before face total; equals added minus removed faces. */
  faceDelta: number
  /** Scene totals after the batch, identical to a summary query's totals. */
  totals: SceneSummaryTotals
  /** True when any id list was capped by the row or byte bound. */
  truncated: boolean
}

/** Machine-readable result of applying a valid, current batch. */
export interface EditBatchSuccess {
  ok: true
  /** Revision after the batch committed. */
  revision: ProjectRevision
  /** Stable ids changed by the batch, in first-command order. */
  affected: EditBatchAffectedIds
  /** Batch label, or null when none was supplied. */
  label: string | null
  /**
   * Compact diff result, present only when the request opted in with
   * `includeCompactResult: true`. Omitted for legacy requests.
   */
  compact?: CompactEditBatchResult
}

/** Why a batch was not applied. */
export type EditBatchFailureCode = 'stale-revision' | 'invalid-batch'

/** Machine-readable result of a rejected batch; the document is unchanged. */
export interface EditBatchFailure {
  ok: false
  code: EditBatchFailureCode
  /** Revision currently open in the editor. */
  revision: ProjectRevision
  /** Schema issues, empty for a stale revision. */
  issues: EditDslIssue[]
}

export type EditBatchResult = EditBatchSuccess | EditBatchFailure

/** Selected stable ids reported by inspection. */
export interface SceneInspectionSelection {
  partIds: string[]
  groupIds: string[]
  faceIds: string[]
}

/** Local transform and identity of one part or group. */
export interface SceneInspectionNode {
  id: string
  name: string
  parentGroupId: string | null
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
  /** Local-space bounds when the renderer can provide them. */
  bounds?: {
    min: Vec3
    max: Vec3
  }
  /**
   * Persisted procedural recipe summary when the part owns one (VUB.4).
   * `stale` compares the stored signature with the resolved mesh, so an
   * authored geometry edit is visible before an update is attempted.
   */
  recipe?: {
    kind: string
    version: number
    partId: string
    signature: string
    stale: boolean
  }
}

/** Compact face record for inspection. */
export interface SceneInspectionFace {
  id: string
  partId: string
  baseColor: Rgba
  textureId: string | null
  /** Assigned named material id, or null when unassigned. */
  materialId: string | null
  /**
   * True when the face has a texture mapping ready for fill or draw; false for
   * a solid face that needs `make-face-paintable` first.
   */
  paintable: boolean
}

/** Machine-readable snapshot an agent uses before submitting a batch. */
export interface SceneInspection {
  revision: ProjectRevision
  selection: SceneInspectionSelection
  groups: SceneInspectionNode[]
  parts: SceneInspectionNode[]
  faces: SceneInspectionFace[]
}

/** One track whose loop seam differs, with the offending channels. */
export interface SceneInspectionClipLoopMismatch {
  nodeId: string
  nodeName: string
  position: boolean
  rotation: boolean
  scale: boolean
}

/** Why a clip cannot travel in an animation library, in precedence order. */
export type SceneInspectionLibraryEligibilityReason =
  | 'empty-clip'
  | 'shared-rig-required'
  | 'shared-rig-changed'
  | 'unregistered-target'

/**
 * Animation-library eligibility for one clip, computed with the same helper
 * as the library export. Present on a clip row only when the clips query
 * opted in with `includeLibraryEligibility`.
 */
export type SceneInspectionLibraryEligibility =
  | { eligible: true }
  | {
      eligible: false
      reason: SceneInspectionLibraryEligibilityReason
      /** First target node that is not a registered rig control. */
      nodeId?: string
    }

/** One clip row returned by a clips inspection query. */
export interface SceneInspectionClip {
  markers?: import('../editor/animationTypes').TimelineMarker[]
  clipId: string
  name: string
  endFrame: number
  loop: boolean
  trackCount: number
  /**
   * Whether every resolved track's frame-zero pose equals its end-frame pose.
   * `null` for a clip with loop disabled; mismatch rows are empty unless the
   * clip loops and a track is open.
   */
  loopClosed: boolean | null
  /** Tracks whose loop seam differs, naming the position/rotation/scale cause. */
  loopMismatches: SceneInspectionClipLoopMismatch[]
  /**
   * Animation-library eligibility, present only when the query set
   * `includeLibraryEligibility: true`. Omitted for legacy requests.
   */
  libraryEligibility?: SceneInspectionLibraryEligibility
}

/** Readiness summary of the declared Shared Rig, or part of a shared-rig page. */
export interface SceneInspectionSharedRig {
  rootGroupId: string
  exportNamespace: string
  controlCount: number
  status: 'compatible' | 'changed'
}

/** One recorded Shared Rig control with its canonical export carrier path. */
export interface SceneInspectionSharedRigControl {
  /** Stored group id of the control in the editable hierarchy. */
  groupId: string
  /** Recorded parent control id, or null for the root control. */
  parentGroupId: string | null
  bindingName: string
  /**
   * Canonical GLB carrier path, for example
   * `car_Rig/body_Pivot/body_Contents/arm_Pivot`. Godot resolves it relative
   * to its mixer root.
   */
  path: string
  /** Recorded rest transform and pivot captured at declaration time. */
  rest: SharedRigRestPose
  /** Rest-layout diagnostics for this control; empty when it still matches. */
  diagnostics: SharedRigDiagnostic[]
}

/** One authored key row returned by a keys inspection query. */
export interface SceneInspectionKey {
  nodeId: string
  frame: number
  /** Omitted when the keys query projects only other channels. */
  position?: Vec3
  /** Omitted when the keys query projects only other channels. */
  rotation?: Quaternion
  /**
   * Effective absolute local pose scale at this frame. A key authored without
   * scale reports the target node's rest scale, matching the absolute-pose
   * rule used by preview and export.
   */
  /** Omitted when the keys query projects only other channels. */
  scale?: Vec3
  /**
   * Whether the stored key authored `scale` (true) or inherited the target
   * node's rest scale (false). Present only on filtered keys query rows; the
   * legacy unfiltered row shape omits this field.
   */
  authoredScale?: boolean
}

/** Stateless offset cursor referencing one committed revision. */
export interface SceneInspectionCursor {
  revision: ProjectRevision
  /** Positive row offset in the current result set. */
  offset: number
  /**
   * Opaque continuation token for batched preview traversal, pinning the
   * issuing query identity and project identity. Absent on ordinary cursors;
   * required on a batched preview cursor.
   */
  token?: string
}

/** Where one face's texture lives. */
export type SceneInspectionTextureKind = 'atlas' | 'legacy-slot' | 'imported'

/** Texture identity for one face-paint inspection row. */
export interface SceneInspectionTexture {
  textureId: string
  width: number
  height: number
  kind: SceneInspectionTextureKind
  /** Stored atlas slot for atlas textures, null otherwise. */
  slot: number | null
}

/** Integer half-open image-space rectangle bounding a face's paint region. */
export interface SceneInspectionBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Compact scene summary counted directly from the document, without
 * constructing full-inspection face or node rows. `cursor` pages the
 * bounded direct-child group counts; totals are global on every page.
 */
export interface SummaryInspectionQuery {
  kind: 'summary'
  cursor?: SceneInspectionCursor
}

/** Selection sizes for a summary page; ids stay available via full inspection. */
export interface SceneSummarySelectionCounts {
  partCount: number
  groupCount: number
  faceCount: number
}

/** Global scene totals for a summary page. */
export interface SceneSummaryTotals {
  partCount: number
  groupCount: number
  faceCount: number
  /** Faces with a texture mapping ready for fill or draw, as in full inspection. */
  paintableFaceCount: number
  clipCount: number
  /** Named materials declared in the project. */
  materialCount: number
}

/**
 * Direct-child counts for one group: `partCount`/`faceCount`/
 * `paintableFaceCount` cover only parts whose parent is this group, and
 * `groupCount` counts only immediate subgroups. Descendants are not folded
 * in, so root-level parts appear in no row.
 */
export interface SceneInspectionGroupCount {
  groupId: string
  parentGroupId: string | null
  partCount: number
  groupCount: number
  faceCount: number
  paintableFaceCount: number
}

/** Result of a summary inspection query. Contains no face rows. */
export interface SummaryInspectionResult {
  kind: 'summary'
  revision: ProjectRevision
  projectName: string
  generation: string
  selection: SceneSummarySelectionCounts
  totals: SceneSummaryTotals
  groups: SceneInspectionGroupCount[]
  nextCursor: SceneInspectionCursor | null
}

/**
 * Compact surface-relief summary query (7t3.8): one bounded page of
 * paint-page rows in document order, each naming the page and whether
 * it carries a height/PNG relief layer. No pixel or PNG payloads are
 * ever returned; `cursor` pages with the shared inspection cursor.
 */
export interface ReliefPagesInspectionQuery {
  kind: 'relief-pages'
  cursor?: SceneInspectionCursor
}

/** Source kind of one paint page relief layer ('none' = flat page). */
export type ReliefPageSourceKind = 'none' | 'height' | 'png'

/**
 * One paint-page relief summary row. `enabled`/`strength` are null on
 * flat pages. Costs stay distinct: `authoredBytes` is the stored
 * source PNG length (0 when flat), while `runtimeNormalBytes` is the
 * decoded RGBA normal texels a lit page would hold (0 when the layer
 * is absent, disabled, or strength 0) — so no map means no allocation.
 */
export interface ReliefPageSummary {
  textureId: string
  name: string
  width: number
  height: number
  sourceKind: ReliefPageSourceKind
  enabled: boolean | null
  strength: number | null
  referencedPartCount: number
  referencedFaceCount: number
  authoredBytes: number
  runtimeNormalBytes: number
  /** Decoded RGBA colour bytes of the page itself (width*height*4). */
  colorBytes: number
}

/** Result of a relief-pages inspection query page. */
export interface ReliefPagesInspectionResult {
  kind: 'relief-pages'
  revision: ProjectRevision
  pages: ReliefPageSummary[]
  /** Total paint pages in the project (all pages, relief or not). */
  totalPageCount: number
  /** Pages carrying a relief layer (enabled or not). */
  reliefPageCount: number
  nextCursor: SceneInspectionCursor | null
}

/** Allowlisted part-row fields for a scoped parts query. `id` is always returned. */
export type PartInspectionField =
  | 'id'
  | 'name'
  | 'parentGroupId'
  | 'position'
  | 'rotation'
  | 'scale'
  | 'pivot'
  | 'bounds'

/** Every allowlisted part-row field, in full-inspection row order. */
export const PART_INSPECTION_FIELDS: readonly PartInspectionField[] = [
  'id',
  'name',
  'parentGroupId',
  'position',
  'rotation',
  'scale',
  'pivot',
  'bounds',
]

/** Allowlisted face-row fields for a scoped faces query. `id` and `partId` are always returned. */
export type FaceInspectionField =
  | 'id'
  | 'partId'
  | 'baseColor'
  | 'textureId'
  | 'paintable'
  | 'materialId'

/** Every allowlisted face-row field, in full-inspection row order. */
export const FACE_INSPECTION_FIELDS: readonly FaceInspectionField[] = [
  'id',
  'partId',
  'baseColor',
  'textureId',
  'paintable',
  'materialId',
]

/**
 * Normalized scope echoed by a scoped parts or faces result. At most one of
 * `groupId` and `partId` is non-null. `includeDescendants` is true only for
 * a group scope that folds in descendant subgroups.
 */
export interface ScopedInspectionScope {
  groupId: string | null
  partId: string | null
  includeDescendants: boolean
}

/**
 * Page parts in document order, optionally scoped to one part or to the
 * direct-child parts of one group (`includeDescendants: true` folds in
 * descendant subgroups). `fields` selects an allowlist of full-inspection
 * part fields; omitting it returns every field, and `[]` returns ids only.
 * Ids are always returned. `cursor` pages the scoped result set.
 */
export interface PartsInspectionQuery {
  kind: 'parts'
  /** Exact stored group id scope; direct children unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Allowlisted fields to return; omit for all fields, `[]` for ids only. */
  fields?: PartInspectionField[]
  cursor?: SceneInspectionCursor
}

/**
 * Page faces in document order (parts in document order, then mesh order),
 * optionally scoped to one part or to one group as in {@link PartsInspectionQuery}.
 * `fields` selects an allowlist of full-inspection face fields; omitting it
 * returns every field, and `[]` returns ids only. Face `id` and owning
 * `partId` are always returned. Use the `face-paint` and `part-topology`
 * queries for texture mappings and mesh topology detail.
 */
export interface FacesInspectionQuery {
  kind: 'faces'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes faces of parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Allowlisted fields to return; omit for all fields, `[]` for ids only. */
  fields?: FaceInspectionField[]
  cursor?: SceneInspectionCursor
}

/** One projected part row: always `id`, plus only the requested fields. */
export interface SceneInspectionPartRow {
  id: string
  name?: string
  parentGroupId?: string | null
  position?: Vec3
  rotation?: Quaternion
  scale?: Vec3
  pivot?: Vec3
  /** Present only when requested and the part has vertices, as in full inspection. */
  bounds?: {
    min: Vec3
    max: Vec3
  }
}

/** One projected face row: always `id` and `partId`, plus only the requested fields. */
export interface SceneInspectionFaceRow {
  id: string
  partId: string
  baseColor?: Rgba
  textureId?: string | null
  paintable?: boolean
  /** Assigned named material id (null when unassigned); present only when requested. */
  materialId?: string | null
}

/** Result of a scoped parts inspection query. */
export interface PartsInspectionResult {
  kind: 'parts'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  items: SceneInspectionPartRow[]
  nextCursor: SceneInspectionCursor | null
}

/** Result of a scoped faces inspection query. */
export interface FacesInspectionResult {
  kind: 'faces'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  items: SceneInspectionFaceRow[]
  nextCursor: SceneInspectionCursor | null
}

/** Metric a geometry query ranks its per-part rows by (descending). */
export type GeometryRankBy = 'triangles' | 'polygons' | 'vertices'

/** Every accepted `rankBy` value for a geometry query, in declaration order. */
export const GEOMETRY_RANK_BY_VALUES: readonly GeometryRankBy[] = [
  'triangles',
  'polygons',
  'vertices',
]

/** Maximum explicit part ids scanned for possible near-coplanar faces. */
export const MAX_SURFACE_NODES = 32
/** Maximum explicit detail/support pairs measured in their support plane. */
export const MAX_SURFACE_DETAIL_PAIRS = 16
/** Maximum mesh faces measured per part by surface evidence. */
export const MAX_SURFACE_FACES_PER_PART = 512
/** Maximum face-pair comparisons examined by surface evidence. */
export const MAX_SURFACE_FACE_PAIR_CHECKS = 50_000
/** Maximum near-coplanar candidate rows returned by surface evidence. */
export const MAX_SURFACE_COPLANAR_CANDIDATES = 32
/** Default plane-distance and overhang tolerance in meters. */
export const DEFAULT_SURFACE_TOLERANCE = 0.001
/** Maximum accepted plane-distance/overhang tolerance in meters. */
export const MAX_SURFACE_TOLERANCE = 1000
/** Default normal parallel-deviation tolerance in degrees. */
export const DEFAULT_SURFACE_ANGLE_TOLERANCE_DEGREES = 5
/** Maximum accepted normal parallel-deviation tolerance in degrees. */
export const MAX_SURFACE_ANGLE_TOLERANCE_DEGREES = 90

/** One explicit detail-to-support part pair measured in the support plane. */
export interface GeometryDetailPairQuery {
  /** Exact stored detail part id. */
  detailId: string
  /** Exact stored support part id; must differ from detailId. */
  supportId: string
}

/** One projected span measurement of a detail against its support face plane. */
export interface GeometryDetailPairMeasurement {
  detailId: string
  supportId: string
  status: 'measured' | 'no-support-face' | 'unmeasurable'
  reason: string | null
  supportFaceId: string | null
  supportNormal: Vec3 | null
  supportPlaneOffset: number | null
  detailSpan: { u: [number, number]; v: [number, number] } | null
  supportSpan: { u: [number, number]; v: [number, number] } | null
  overhang: {
    u: number
    v: number
    max: number
    sides: { uMin: number; uMax: number; vMin: number; vMax: number }
  } | null
  detailPlaneDistance: { min: number; max: number } | null
  withinSupport: boolean | null
  tolerance: number
  detailVertexCount: number
  supportVertexCount: number
  facesTruncated: boolean
}

/** A possible near-coplanar face pair candidate (never defect proof). */
export interface GeometryCoplanarCandidate {
  partIds: [string, string]
  faceIds: [string, string]
  normalAngleDegrees: number
  parallelDeviationDegrees: number
  planeDistance: number
  overlapArea: number
  tolerance: number
  angleToleranceDegrees: number
  candidate: true
  defectClaim: false
}

/** Search-budget accounting for geometry surface evidence. */
export interface GeometrySurfaceSearch {
  partsScanned: number
  facesScanned: number
  maxFacesPerPart: number
  facePairsChecked: number
  facePairBudget: number
  truncated: boolean
  incompleteReason: 'face-pair-budget' | 'face-limit' | null
  truncatedFacePartIds: string[]
}

/** Rest-pose measured surface evidence returned only when requested. */
export interface GeometrySurfaceEvidence {
  pose: 'rest'
  tolerance: number
  angleToleranceDegrees: number
  detailPairs: GeometryDetailPairMeasurement[]
  coplanar: {
    candidates: GeometryCoplanarCandidate[]
    totalCandidateCount: number
    candidatesTruncated: boolean
    maxCandidates: number
  }
  search: GeometrySurfaceSearch
}

/**
 * Ranked geometry budgets and redundant-mesh candidates for one scope,
 * without reading face/vertex rows for unrelated parts. Scope resolution
 * is exactly the scoped parts/faces semantics ({@link PartsInspectionQuery}):
 * omit both ids for the whole scene, `partId` for one part, or `groupId`
 * for direct-child parts (`includeDescendants: true` folds in descendant
 * subgroups). `rankBy` defaults to `'triangles'`; group rows always rank
 * by triangles. `cursor` pages the ranked parts and groups lists in
 * parallel with one shared offset. The query is read-only: it never
 * mutates, deletes or simplifies anything.
 */
export interface GeometryInspectionQuery {
  kind: 'geometry'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Per-part ranking metric, descending; ties keep document order. Defaults to `'triangles'`. */
  rankBy?: GeometryRankBy
  /** Optional 1-32 distinct stored part ids scanned for possible near-coplanar faces. */
  surfaceNodeIds?: string[]
  /** Optional 1-16 explicit detail/support part pairs measured in the support plane. */
  detailPairs?: GeometryDetailPairQuery[]
  /** Optional surface plane/overhang tolerance in meters (default 0.001). */
  surfaceTolerance?: number
  /** Optional normal parallel-deviation tolerance in degrees (default 5). */
  surfaceAngleToleranceDegrees?: number
  cursor?: SceneInspectionCursor
}

/**
 * Export-cost query: counts of the committed model-only GLB output,
 * counted from the document derivation without encoding anything.
 * Exact record: `{ kind: 'export-budget' }` only.
 */
export interface ExportBudgetInspectionQuery {
  kind: 'export-budget'
}

/**
 * Live viewport frame receipt query: reports the last completed live
 * render's actual WebGL submissions and provenance, or an explicit
 * stale/transient/context-lost/unavailable status. Exact record:
 * `{ kind: 'viewport-stats' }` only. Read-only; never forces a redraw.
 */
export interface ViewportStatsInspectionQuery {
  kind: 'viewport-stats'
  /** Optional live playback sample window, in integer milliseconds [250, 5000]. */
  playbackWindowMs?: number
}

/** Read one node's semantic extras by stable id (B5). Exact record. */
export interface NodeMetadataInspectionQuery {
  kind: 'node-metadata'
  /** Exact stored part or group id. */
  nodeId: string
}

/**
 * Read one node's world transform by stable id (N04). Exact record.
 * Rest-pose only: the committed document transforms, no clip sampling.
 */
export interface SpatialInspectionQuery {
  kind: 'spatial'
  /** Single-node mode: exact stored part or group id. Exactly one of `nodeId`/`groupId`. */
  nodeId?: string
  /**
   * Group-rows mode (N06): page spatial rows for this group and its child
   * nodes (descendants when `includeDescendants` is true). Exactly one of
   * `nodeId`/`groupId`; `cursor` is only valid in this mode.
   */
  groupId?: string
  /**
   * Group nodes only: include descendant parts' vertices in `bounds`
   * (group-local and world frames) and, in rows mode, descendant nodes.
   * Defaults false — a bare group has no mesh of its own, so its bounds
   * are null. Rejected for part nodes in single-node mode.
   */
  includeDescendants?: boolean
  /** Committed clip to sample; requires `frame`. */
  clipId?: string
  /** Exact frame to sample; with `clipId` it must lie within the clip, alone it samples every clip (render semantics). */
  frame?: number
  /** Rows-mode page cursor, bound to revision, frame and clip (N06). */
  cursor?: SpatialPageCursor
}

/** Inclusive sampled frame range for `motion-analysis`: start..end by step, endpoint once. */
export interface MotionFrameRange {
  /** First sampled frame, a nonnegative safe integer within the clip. */
  start: number
  /** Last sampled frame, a nonnegative safe integer within the clip. */
  end: number
  /** Positive safe integer frame stride; the endpoint is sampled exactly once. */
  step: number
}

/**
 * One explicit moving clearance pair (4m0.3): two distinct stored part ids
 * whose world surfaces are measured at every sampled frame. Optional
 * `tolerance` and `clearance` override the request-level defaults in world
 * metres.
 */
export interface MotionAnalysisPairSpec {
  /** Exactly two distinct stored part ids. */
  partIds: [string, string]
  /** Nonnegative finite designed-contact tolerance override in metres. */
  tolerance?: number
  /** Nonnegative finite required-clearance override in metres. */
  clearance?: number
}

/**
 * Bounded animated range query (4m0.2/4m0.3): sample one committed clip over
 * `frameRange` for up to 16 target nodes relative to optional `relativeTo`,
 * and optionally measure up to 16 explicit moving surface pairs. Target mesh
 * vertices are transformed into the reference frame per sample;
 * bounds/extrema are reference-frame coordinates while `travelM`, closure
 * distances and pair gaps are world metres. At most 256 poses, 250000 vertex
 * samples, 250000 shared triangle-pair surface checks and 12288 result row
 * bytes are evaluated per request; caps and cancellation return an explicit
 * partial result with unmeasured frames/targets/pairs. Explicit pairs resolve
 * stored parts through the editor distance kernel and distinguish designed
 * contact, clearance violations, surface intersections and AABB penetration
 * candidates; absence from a contact graph never infers a gap. Read-only:
 * never changes revision, document, selection, playhead or history.
 */
export interface MotionAnalysisInspectionQuery {
  autoPairs?: boolean
  kind: 'motion-analysis'
  /** Exact stored clip id to sample. */
  clipId: string
  /** 1-16 distinct stored part or group ids to measure. */
  targetIds: string[]
  /** Optional stored part/group id whose world frame bounds are measured in; omitted uses world. */
  relativeTo?: string
  /** Required integer frame bounds inside the clip and positive integer step. */
  frameRange: MotionFrameRange
  /** Optional 1-16 explicit stored part pairs measured at every sampled pose. */
  pairs?: MotionAnalysisPairSpec[]
  /** Default designed-contact tolerance in world metres (nonnegative finite, default 0). */
  tolerance?: number
  /** Default required clearance in world metres (nonnegative finite, default 0). */
  clearance?: number
}

/**
 * Screen-layout query (V01): normalized top-left screen rectangles for
 * explicit node ids under one fixed physical camera (saved `cameraId`
 * xor explicit `camera`). `width`/`height` are the sample size the
 * aspect is derived from (default 512x512); rectangles are normalized
 * so only the aspect matters. Pose sampling follows spatial rules.
 */
export interface ScreenLayoutInspectionQuery {
  kind: 'screen-layout'
  /** Ordered distinct existing part/group ids to measure (1-64). */
  nodeIds: string[]
  /** Saved camera id to resolve; exactly one of `cameraId`/`camera`. */
  cameraId?: string
  /** Explicit fixed camera pose/lens; exactly one of `cameraId`/`camera`. */
  camera?: {
    position: Vec3
    target: Vec3
    up?: Vec3
    projection?: 'perspective' | 'orthographic'
    fovDegrees?: number
    orthoHeight?: number
  }
  /** Sample width in pixels (16-1024, default 512). */
  width?: number
  /** Sample height in pixels (16-1024, default 512). */
  height?: number
  /** Committed clip to sample; requires `frame`. */
  clipId?: string
  /** Exact frame to sample (render semantics when clipId is omitted). */
  frame?: number
}

/** Read-only previews share the editor's request shape and emit ordinary pose keys. */
export type AnimationPreviewQuery =
  | ({ kind: 'target-preview'; baseRevision: number } & import('../editor/chainBake').ChainRequest)
  | { kind: 'saved-poses'; baseRevision: number }
  | { kind: 'pose-preview'; baseRevision: number; clipId: string; poseId: string; frame: number;
      toPoseId?: string; endFrame?: number; overwrite?: boolean; counterparts?: Record<string, string> }

interface KeyPreview {
  revision: number
  clipId: string
  commands: SetKeyCommand[]
  affectedNodeIds: string[]
  replacedKeyCount: number
  frameCount: number
}

export type AnimationPreviewResult =
  | (KeyPreview & { kind: 'target-preview'; pointError: number; angleError: number;
      worstPointFrame: number; worstAngleFrame: number })
  | (KeyPreview & { kind: 'pose-preview' })
  | { kind: 'saved-poses'; revision: number;
      items: Array<{ id: string; name: string; rigNamespace: string; bindings: string[] }> }

/**
 * Read-only bounded shot plan (FL8.16): resolves explicit view/camera+frame
 * pairs in one comparison sheet against the shared output clock, gate and
 * shot camera resolver. Returns per-cell matrices, source frames, timing,
 * coverage and normalized dialog settings; never renders pixels or mutates.
 */
export interface ShotPlanInspectionQuery {
  clearance?: { subjectIds: string[]; safeInset?: number }
  kind: 'shot-plan'
  /** Optional revision pin; stale values reject stale-revision. */
  baseRevision?: number
  /** Committed clip driving the output clock and default cell sampling. */
  clipId: string
  /** 1-9 ordered cells; each exactly one of view, cameraId or sequence source. */
  views: Array<{
    view?: 'front' | 'back' | 'left' | 'right' | 'three-quarter' | 'top'
    cameraId?: string
    source?: { kind: 'sequence' }
    clipId?: string
    frame?: number
    animated?: boolean
  }>
  width?: number
  height?: number
  columns?: number
  projection?: 'perspective' | 'orthographic'
  fovDegrees?: number
  cameraMode?: 'physical'
  padding?: number
  zoom?: number
  targetPartIds?: string[]
  targetGroupIds?: string[]
  repeat?: boolean
  frameStep?: number
  fps?: number
  startFrame?: number
  endFrame?: number
  speed?: number
  direction?: 'forward' | 'reverse' | 'bounce'
  background?: 'transparent' | readonly [number, number, number]
  paletteBudget?: 'low' | 'high'
  dither?: boolean
  alphaPolicy?: 'binary' | 'composite'
}

/**
 * Scoped surface summary (4m0.4, extended by 4m0.5): one part, one group's
 * direct-child parts (or descendant subtree) or the whole scene, using the
 * same scope rules as `parts`/`faces`. Measures rest-pose world-space face
 * areas, base RGBA and resolved solid color rankings, material identity
 * bindings, appearance flags, mapped and enabled-normal-map coverage, and
 * deduplicated referenced sheet dimensions. Top color/binding lists are
 * capped at 32 rows with omitted counts; `sheets` pages unique referenced
 * sheets by id (shared sheets count once) with a revision-pinned cursor.
 * Opt-in `includeSheetEvidence` adds bounded per-sheet color/normal digests,
 * enablement and stored texel statistics; omitted keeps the 4m0.4 response
 * byte-identical. No pixel/PNG/base64 payloads are ever returned. Read-only:
 * never changes revision, selection, history or dirty state.
 */
export interface SurfaceAnalysisInspectionQuery {
  kind: 'surface-analysis'
  /** Exact stored group id scope; direct children unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /**
   * Opt into bounded per-sheet evidence on paged `sheets` rows plus the
   * top-level `sheetEvidence` summary (4m0.5). Omitted or false keeps the
   * legacy 4m0.4 response unchanged.
   */
  includeSheetEvidence?: boolean
  /** Pages unique referenced sheet rows; pinned to revision. */
  cursor?: SceneInspectionCursor
}

export interface SolidPaletteInspectionQuery {
  kind: 'solid-palette'
  groupId?: string
  partId?: string
  includeDescendants?: boolean
  cursor?: SceneInspectionCursor
}

/**
 * Bounded, deterministic, read-only solid-color consolidation proposal
 * (4m0.11). Scopes like `surface-analysis` (one part, a group's direct-child
 * parts or descendant subtree, or the whole scene). Eligible faces are
 * opaque, unmapped, unbound, non-emissive solid faces; locked, mapped
 * (including shared UVs), transparent/alpha or explicit-alphaMode,
 * material-bound (including dangling bindings) and emissive faces are
 * excluded with reason counts and never recolored. `maxChannelDelta` is the
 * required inclusive maximum sRGB channel distance
 * `max(|R1-R2|,|G1-G2|,|B1-B2|)` (integer 0..255; alpha is always 255 on
 * eligible faces). Candidate colors are ranked by face count descending then
 * RGBA ascending; each becomes a representative unless assigned to the
 * nearest original representative within the threshold (distance ascending,
 * then representative face count descending, then RGBA ascending). Merged
 * colors never become representatives, so there is no transitive drift.
 * The result reports mappings, per-mapping and maximum shifts, exclusions,
 * affected scope, a ready-to-apply atomic `recolor-faces` batch bound by its
 * `previewDigest`/`proposalDigest`, and prospective preflight plus
 * before/after model-only budget counts. Oversized plans are reported blocked
 * with no batch. Read-only: never changes revision, selection, history or
 * dirty state.
 */
export interface ColorConsolidationProposalQuery {
  kind: 'color-consolidation-proposal'
  /** Inclusive maximum RGB channel delta in sRGB bytes (integer 0..255). */
  maxChannelDelta: number
  /** Exact stored group id scope; direct children unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
}

/** Page cursor for spatial rows, bound to the sampled frame/clip (N06). */
export interface SpatialPageCursor {
  revision: number
  offset: number
  frame?: number | null
  clipId?: string | null
}

/** Paged named-materials inspection sorted by id (M5). */
export interface MaterialsInspectionQuery {
  kind: 'materials'
  cursor?: SceneInspectionCursor
}

/** Paged linked-instance inspection sorted by copy root id (I03). */
export interface InstancesInspectionQuery {
  kind: 'instances'
  cursor?: SceneInspectionCursor
}

/** One linked-instance row with its current/stale/broken status (I03). */
export interface InstanceInspectionRow {
  copyRootId: string
  sourceGroupId: string
  status: 'current' | 'stale' | 'broken'
  /** Stored source signature from stamp time. */
  signature: string
  /** Correspondence size (source nodes mapped to copy nodes). */
  nodeCount: number
  /** Correspondence size (source faces mapped to copy faces). */
  faceCount: number
  /** Number of mapped copy faces protected from source paint refresh (I09). */
  paintOverrideCount: number
  /** Source part ids holding at least one paint override, sorted (I09). */
  paintOverridePartIds: string[]
}

/** Result of an instances inspection query. */
export interface InstancesInspectionResult {
  kind: 'instances'
  revision: ProjectRevision
  items: InstanceInspectionRow[]
  nextCursor: SceneInspectionCursor | null
}

/** Scoped geometry totals, counted over the scoped parts on every page. */
export interface GeometryInspectionTotals {
  partCount: number
  /**
   * Groups in scope, matching the groups listed by this query: every group
   * for a whole-scene query; the scoped group plus descendant groups when
   * `includeDescendants` is true, or just the scoped group otherwise; for
   * a part scope, the part's parent group (0 when the part is loose).
   */
  groupCount: number
  /** Sum of per-part face counts (polygons). */
  polygonCount: number
  /** Sum of per-face `max(0, vertexCount - 2)` — the fan-equivalent rendered triangle count. */
  triangleCount: number
  /** Sum of per-part mesh vertex counts. */
  vertexCount: number
  /**
   * Sum of per-part unique undirected vertex-id edges from face loops
   * (per-part dedupe only; edges are never merged across parts).
   */
  uniqueEdgeCount: number
  /**
   * Scoped parts hidden in the host session view state (`PartViewState`).
   * Hidden is host/session state, not a document field: the committed
   * document record carries no hidden flag. Hidden parts still count in
   * every total and row.
   */
  hiddenPartCount: number
}

/** One ranked per-part geometry budget row. Aggregates only — no face or vertex rows. */
export interface GeometryPartBudgetRow {
  partId: string
  name: string
  parentGroupId: string | null
  /** Host view-state visibility (see {@link GeometryInspectionTotals.hiddenPartCount}). */
  hidden: boolean
  polygonCount: number
  triangleCount: number
  vertexCount: number
  uniqueEdgeCount: number
}

/**
 * One ranked group geometry budget row. Counts are subtree-inclusive
 * rollups over the parts in scope whose ancestor chain includes this
 * group (unlike summary rows, which count direct children only): in a
 * whole-scene query a group's row folds in every descendant group's
 * scoped parts, while a direct-child group scope lists only that group
 * and rolls up only its scoped direct-child parts. Ranked by
 * `triangleCount` descending; ties keep group document order.
 */
export interface GeometryGroupBudgetRow {
  groupId: string
  name: string
  parentGroupId: string | null
  partCount: number
  polygonCount: number
  triangleCount: number
  vertexCount: number
  hiddenPartCount: number
}

/** Evidence shared by a duplicate-mesh candidate. */
export interface GeometryDuplicateEvidence {
  /** Every part sharing the local mesh signature, in document order. */
  partIds: string[]
  /** Per-part face count (identical for every part in the set). */
  polygonCount: number
  /** Per-part fan-equivalent triangle count (identical for every part in the set). */
  triangleCount: number
  /** Per-part mesh vertex count (identical for every part in the set). */
  vertexCount: number
  /** Triangles saved by keeping one copy: `(partIds.length - 1) * triangleCount`. */
  potentialSavingsTriangles: number
}

/**
 * A set of scoped parts with identical local mesh geometry and topology.
 * The signature covers, in mesh order, the exact vertex positions and the
 * face loops as vertex-index sequences, plus each face's authored
 * smooth-shading and two-sided flags. It excludes base colour, texture
 * mapping (texture id, slot, UVs), material assignment, ids, names and
 * transforms, so repainted or retextured copies are still duplicates and
 * differently placed/scaled copies of one mesh group together. Parts are
 * grouped by the full signature string; only a short FNV-1a hash of it is
 * returned. Reporting only — nothing is deleted or merged.
 */
export interface GeometryDuplicateCandidate {
  kind: 'duplicate-mesh'
  /** Short deterministic FNV-1a hash of the full local mesh signature. */
  signatureHash: string
  evidence: GeometryDuplicateEvidence
}

/** Evidence for one hidden scoped part. */
export interface GeometryHiddenEvidence {
  hidden: true
  polygonCount: number
  triangleCount: number
  vertexCount: number
}

/** One scoped part hidden in the host session view state. */
export interface GeometryHiddenCandidate {
  kind: 'hidden-part'
  partId: string
  hidden: true
  evidence: GeometryHiddenEvidence
}

/** World axis-aligned bounding box as min/max coordinate arrays. */
export interface GeometryAabb {
  min: [number, number, number]
  max: [number, number, number]
}

/** Evidence for one likely-enclosed scoped part. */
export interface GeometryEnclosedEvidence {
  partAabb: GeometryAabb
  containerAabb: GeometryAabb
  /**
   * Scoped parts (excluding the part itself and the chosen container)
   * whose world AABBs intersect the part's AABB, in document order.
   * Other containing parts are not excluded and therefore appear here.
   */
  intersectingPartIds: string[]
  /** Part AABB volume / container AABB volume (0 when the container volume is 0). */
  volumeRatio: number
  /** The part's fan-equivalent triangle count: the saving if it were removed. */
  potentialSavingsTriangles: number
  triangleCount: number
  /**
   * True when the part itself or an ancestor group has an authored key in
   * any clip. Bounds always use the committed rest pose; keys are ignored.
   */
  underAnimatedAncestor: boolean
}

/**
 * One scoped part whose rest-pose world AABB is contained in another
 * scoped part's world AABB. The container is the smallest-volume
 * containing part (document order breaks volume ties). `containment` is
 * `'sphere-in-aabb'` when the part's bounding sphere (AABB-centre sphere
 * through its farthest world vertex) also fits inside the container
 * AABB — the stronger claim — and plain `'aabb'` otherwise.
 * `confidence` is `'likely'` only for sphere containment with no
 * intersecting neighbour; any intersecting visible neighbour or an
 * AABB-only containment demotes the candidate to `'possible'` with
 * `possiblyVisibleRisk: true`, because AABB containment in an open mesh
 * does not prove the part is invisible. Reporting only.
 */
export interface GeometryEnclosedCandidate {
  kind: 'enclosed-part'
  partId: string
  containerPartId: string
  containment: 'aabb' | 'sphere-in-aabb'
  confidence: 'likely' | 'possible'
  possiblyVisibleRisk: boolean
  evidence: GeometryEnclosedEvidence
}

/**
 * One redundant-mesh candidate. Kinds never merge: the same part may
 * appear in a duplicate-mesh set, a hidden-part row and an enclosed-part
 * row at once.
 */
export type GeometryCandidate =
  | GeometryDuplicateCandidate
  | GeometryHiddenCandidate
  | GeometryEnclosedCandidate

/**
 * Result of a geometry inspection query. `parts` and `groups` are ranked
 * pages sharing one cursor offset: each page returns the same number of
 * rows from both lists (the smaller of the two lists' row/byte fitting
 * counts, both capped at {@link MAX_INSPECTION_PAGE_ROWS} rows and
 * {@link MAX_GEOMETRY_PAGE_BYTES} UTF-8 bytes per list), so following
 * `nextCursor` never skips or repeats a row in either list, and once one
 * list is exhausted the other pages at its full fitting count.
 * `nextCursor` is non-null while either list remains. `candidates` is
 * the same bounded candidate list on every page (duplicate sets in
 * first-part document order, then hidden parts, then enclosed parts,
 * each in document order), capped at {@link MAX_GEOMETRY_CANDIDATES};
 * `totalCandidateCount` is exact before the cap. The enclosed search
 * performs at most {@link MAX_GEOMETRY_PAIR_CHECKS} world-AABB pair
 * comparisons in document order over scoped vertex-bearing parts;
 * `pairChecksPerformed` counts the comparisons made and
 * `searchTruncated` flags an exhausted budget (candidates found earlier
 * are still returned, but intersecting-part evidence may then be
 * partial). Part rows rank descending by `rankBy` with document-order
 * tie-breaks; group rows rank descending by triangles. Read-only.
 */
export interface GeometryInspectionResult {
  kind: 'geometry'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  /** Echoed ranking metric for the part rows (`'triangles'` when omitted). */
  rankBy: GeometryRankBy
  totals: GeometryInspectionTotals
  parts: GeometryPartBudgetRow[]
  groups: GeometryGroupBudgetRow[]
  candidates: GeometryCandidate[]
  /** Exact candidate count before the {@link MAX_GEOMETRY_CANDIDATES} cap. */
  totalCandidateCount: number
  /** True when more candidates exist than the returned cap allows. */
  candidatesTruncated: boolean
  /** World-AABB pair comparisons performed by the enclosed search. */
  pairChecksPerformed: number
  /** True when the enclosed search stopped at the pair budget. */
  searchTruncated: boolean
  /** Present only when surfaceNodeIds or detailPairs were requested. */
  surfaceEvidence?: GeometrySurfaceEvidence
  nextCursor: SceneInspectionCursor | null
}

/**
 * Read-only simplify preview for one scope, without touching the document,
 * revision, selection or undo history. Scope resolution is exactly the
 * scoped parts/faces/geometry semantics ({@link PartsInspectionQuery}):
 * omit both ids for the whole scene, `partId` for one part, or `groupId`
 * for direct-child parts (`includeDescendants: true` folds in descendant
 * subgroups). By default at most {@link MAX_SIMPLIFY_PREVIEW_PARTS} scoped
 * parts are classified; over the cap the query fails with
 * `simplify-scope-too-large`. With `batched: true` the same analysis
 * traverses any scope size in deterministic batches in document order:
 * each call classifies at most {@link MAX_PREVIEW_BATCH_PARTS} parts, returns
 * at most {@link MAX_INSPECTION_PAGE_ROWS} rows / {@link MAX_SIMPLIFY_PAGE_BYTES}
 * UTF-8 bytes, and returns a `nextCursor` carrying an opaque token pinning
 * revision, query identity and project identity. Batched `totals` cover only
 * the returned page rows (aggregate numeric totals and `skipReasonCounts`
 * across pages; `scopePartCount` is exact for the full scope); default
 * non-batched `totals` cover the full scope on every page. A matching
 * `simplify-parts` apply re-derives this classification, so it never
 * consumes preview pages and keeps its own 512-part bound.
 */
export interface SimplifyPreviewQuery {
  kind: 'simplify-preview'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /**
   * Opt into bounded batched traversal for deterministic whole-scope
   * analysis beyond the default 512-part preview cap. Page `totals` are
   * page-local; continuation is pinned through `cursor.token`.
   */
  batched?: boolean
  cursor?: SceneInspectionCursor
}

/**
 * Why a scoped part is skipped by a simplify preview (and strict-rejected by
 * a `simplify-parts` apply). Component-level exclusions inside
 * `simplifyModel` (a nonmanifold seam, a split shell with no clean coplanar
 * seam, differing solid colours, detailed mapped paint, a mixed
 * solid/mapped component) are NOT part-level skips: such a part is
 * `simplifiable` when another seam merges safely, or `unchanged` when none
 * does, with the blocked faces left untouched.
 */
export type SimplifySkipReason =
  /** Host view-state lock (`PartViewState.lockedPartIds`). */
  | 'locked'
  /** Host view-state hidden flag (`PartViewState.hiddenPartIds`). */
  | 'hidden'
  /**
   * A merge would collapse faces carrying conflicting named-material
   * assignments (`materialId` differs across the faces one merged region
   * consumes). `simplifyModel` itself ignores `materialId`, so the planner
   * guards it: uniform assignments are restored onto the survivor, mixed
   * assignments skip the part rather than silently dropping one side.
   */
  | 'nonuniform-material'
  /**
   * A merge would collapse faces carrying conflicting authored face
   * settings (`emissive`, `unlit`, `mapTint`, alpha, shading or sidedness,
   * including absent-vs-present). The planner skips the part instead of
   * silently dropping one side's appearance.
   */
  | 'nonuniform-appearance'
  /** The mesh cannot be classified at all (e.g. a face references a missing vertex). */
  | 'unsupported'

/** Before/after mesh aggregates for one preview row (same counting as the geometry query). */
export interface SimplifyPartCounts {
  /** Face count (polygons). */
  polygons: number
  /** Sum of per-face `max(0, vertexCount - 2)` — the fan-equivalent rendered triangle count. */
  triangles: number
  /** Mesh vertex count. */
  vertices: number
  /** Unique undirected vertex-id edges from face loops (per-part dedupe only). */
  uniqueEdges: number
}

/**
 * One scoped part's simplify preview row, in document order. `after` is
 * present unless the part is `skipped`; `savedTriangles` is
 * `before.triangles - after.triangles` (0 for skipped and unchanged rows,
 * and possibly 0 for a simplifiable row that only removes polygons).
 */
export interface SimplifyPreviewRow {
  targetTriangles?: number
  targetReached?: boolean
  candidateDigest?: string
  savings?: import('./polygonSavings').PolygonSavingsRank & {
    groupId: string | null; mappedPaint: boolean; topology: string; copies: number
  }
  partId: string
  name: string
  status: 'simplifiable' | 'skipped' | 'unchanged'
  /** Present only when `status` is `'skipped'`. */
  skipReason?: SimplifySkipReason
  before: SimplifyPartCounts
  /** Present unless `status` is `'skipped'`. */
  after?: SimplifyPartCounts
  savedTriangles: number
}

/**
 * Simplify totals for the preview scope (default mode) or the returned page
 * rows (batched mode). Triangle sums cover the non-skipped parts only (a
 * skipped part has no `after`): `beforeTriangles` sums `before.triangles`
 * over simplifiable + unchanged rows, `afterTriangles` sums their
 * `after.triangles`, and `savedTriangles` is the difference. Skipped parts
 * are geometry that was not analysed (never predicted savings); when
 * `skippedCount > 0`, `skipReasonCounts` aggregates them by reason so
 * zero-savings results separately explain skipped geometry and
 * `unchangedCount`. When no scoped part is skipped (the only case an apply
 * accepts), `afterTriangles` equals the scoped geometry query's
 * `triangleCount` after the apply.
 */
export interface SimplifyPreviewTotals {
  beforeTriangles: number
  afterTriangles: number
  savedTriangles: number
  simplifiableCount: number
  skippedCount: number
  unchangedCount: number
  /**
   * Skipped-part counts by reason in canonical reason order, present only
   * when `skippedCount > 0`. Sum with `unchangedCount` to explain zero
   * predicted savings (`savedTriangles === 0`).
   */
  skipReasonCounts?: Partial<Record<SimplifySkipReason, number>>
}

/**
 * Result of a simplify-preview query. `rows` is one page in document order
 * (never ranked); following `nextCursor` walks the full scope without
 * skipping or repeating a row, while default-mode `totals` cover the full
 * scope. `batched: true` marks batched traversal: `scopePartCount` is the
 * exact scoped part total, `totals` cover only this page's rows, and the
 * continuation cursor carries a `token` pinning revision, query and project.
 * Read-only: nothing in the document, revision, selection or history moves.
 */
export interface SimplifyPreviewResult {
  kind: 'simplify-preview'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  /** Present only for batched traversal (`batched: true`). */
  batched?: true
  /** Exact full-scope part count; present only for batched traversal. */
  scopePartCount?: number
  rows: SimplifyPreviewRow[]
  totals: SimplifyPreviewTotals
  nextCursor: SceneInspectionCursor | null
}

/**
 * Read-only pack preview for one scope (same scope rules as parts/faces and
 * `simplify-preview`; at most {@link MAX_PACK_PREVIEW_PARTS} scoped parts).
 * Runs the same scope classifier and sheet planner as a `pack-parts` apply
 * without allocating sheet pixels or touching the document, and reports the
 * projected sheet dimensions, used area, gutters, per-part eligibility rows,
 * blocked locked-layout textures and affected ids. `cursor` pages `rows`
 * ({@link MAX_INSPECTION_PAGE_ROWS} rows / {@link MAX_SIMPLIFY_PAGE_BYTES}
 * UTF-8 bytes) pinned to `revision`; `sheet`, `affected` and status always
 * cover the full scope. Echo the returned revision as `previewRevision` on
 * `pack-parts`.
 */
export interface PackPreviewQuery {
  kind: 'pack-preview'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Square side for each solid face island; integer 2-256, default 32. */
  solidIslandSize?: number
  /** Padding around every packed region; integer 0-8, default 1. */
  gutter?: number
  cursor?: SceneInspectionCursor
}

/** Why one scoped part is skipped by a pack preview and strict `pack-parts`. */
export type PackPreviewSkipReason =
  | 'hidden'
  | 'locked'
  | 'linked-instance'
  | 'skinned-edit-blocked'
  | 'layout-locked'

/** One scoped part's eligibility row, in document order. */
export interface PackPreviewRow {
  partId: string
  name: string
  status: 'eligible' | 'skipped'
  /** Present only when `status` is `'skipped'`. */
  skipReason?: PackPreviewSkipReason
  faceCount: number
  mappedFaceCount: number
  solidFaceCount: number
}

/** Effective planner options echoed by a pack preview. */
export interface PackPreviewOptions {
  solidIslandSize: number
  gutter: number
  maxAxis: number
  maxPixels: number
}

/** Projected sheet accounting, present only when the scope is packable. */
export interface PackPreviewSheet {
  width: number
  height: number
  /** Farthest painted content extent including the gutter. */
  usedWidth: number
  usedHeight: number
  /** Sum of unpadded region areas. */
  usedArea: number
  /** Full sheet area, `width * height`. */
  sheetArea: number
  sourceRegions: number
  solidIslands: number
}

/** Ids one successful pack would create, rewrite or remove. */
export interface PackPreviewAffected {
  partIds: string[]
  faceIds: string[]
  textureIds: string[]
  removedTextureIds: string[]
  retainedTextureIds: string[]
  /** Exact totals before the {@link MAX_PACK_PREVIEW_IDS} cap. */
  partCount: number
  faceCount: number
  textureCount: number
  /** True when any id list was capped. */
  truncated: boolean
}

/** Result of a pack-preview query. Read-only. */
export interface PackPreviewResult {
  kind: 'pack-preview'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  options: PackPreviewOptions
  status: 'ready' | 'blocked' | 'overflow' | 'unsupported-uv' | 'no-scope'
  /** Present only when `status` is `'ready'`. */
  sheet: PackPreviewSheet | null
  /** Present only for a planning failure, with the same code semantics as the command. */
  failurePartId?: string
  failureFaceId?: string
  /** Required sheet size for an overflow, else null. */
  required: { width: number; height: number } | null
  /** Sorted locked-layout texture ids that block the scope. */
  blockedTextureIds: string[]
  /** Present only when `status` is `'ready'`. */
  affected: PackPreviewAffected | null
  rows: PackPreviewRow[]
  message: string | null
  nextCursor: SceneInspectionCursor | null
}

/**
 * Read-only delete-group impact preview. Runs the same descendant inventory
 * as the editor impact prompt and the `delete-group` subtree command: the
 * target group, every nested group and part, the clips/tracks/keys that would
 * be removed, and protected or locked nodes that make the removal invalid.
 * `subtree` defaults to false, mirroring the command's empty-only default;
 * with false a populated group reports `group-not-empty`. Read-only: the
 * document, revision, selection and undo history never move. Echo the
 * returned revision as `previewRevision` on a subtree `delete-group`.
 */
export interface DeleteGroupPreviewQuery {
  kind: 'delete-group-preview'
  /** Exact stored id of an existing group. */
  groupId: string
  /** Inventory the whole subtree; false or omitted mirrors empty-only. */
  subtree?: boolean
}

/** Why a previewed deletion cannot be applied, with a display message. */
export interface DeleteGroupPreviewBlocker {
  code:
    | 'group-not-empty'
    | 'keyed-target'
    | 'delete-group-rig-member'
    | 'linked-instance'
  | 'skinned-edit-blocked'
    | 'part-locked'
  message: string
}

/**
 * Result of a delete-group-preview query. Counts describe the requested
 * scope even when a blocker refuses it, so an impact prompt can still show
 * what a recursive removal would touch. `lockedNodeIds` is unique and
 * bounded by {@link MAX_DELETE_GROUP_PREVIEW_LOCKS}; `lockedNodeCount` is
 * always exact. `deletable` is true only with no blockers and no locks.
 */
export interface DeleteGroupPreviewResult {
  kind: 'delete-group-preview'
  revision: ProjectRevision
  groupId: string
  subtree: boolean
  /** Target group plus every descendant group in document order. */
  groupCount: number
  /** Every direct and nested part in the requested subtree. */
  partCount: number
  /** Faces carried by the removed parts. */
  faceCount: number
  /** Texture records owned by removed parts (retained or removed). */
  textureCount: number
  /** Unique clips with at least one removed track. */
  clipCount: number
  /** Tracks removed from clips. */
  trackCount: number
  /** Authored keys on those removed tracks. */
  keyCount: number
  /** Unique ids of locked nodes in the requested subtree, bounded. */
  lockedNodeIds: string[]
  /** Exact locked-node total before the bounded list. */
  lockedNodeCount: number
  blockers: DeleteGroupPreviewBlocker[]
  deletable: boolean
}

/** Maximum locked ids echoed by one delete-group-preview result. */
export const MAX_DELETE_GROUP_PREVIEW_LOCKS = 64

/**
 * Read-only socket-fit preview (2qk.1). Resolves two validated socket
 * groups and one explicit moving assembly, then reports the current
 * misalignment (distance, angle and authored span difference) and the
 * solved parent-local pose under the documented mating convention
 * (socket local +Y is the mating axis, anti-parallel mate, optional roll
 * about that normal and offset in target-socket axes). Nothing is
 * mutated; echo the returned revision as `fitRevision` on a
 * `snap-sockets` command.
 */
export interface SocketFitQuery {
  kind: 'socket-fit'
  /** Exact stored id of the moving assembly root (part or group). */
  movingRootId: string
  /** Exact stored id of a validated socket group inside the moving assembly. */
  movingSocketId: string
  /** Exact stored id of the target validated socket group. */
  targetSocketId: string
  /** Roll about the moving socket local +Y; finite, default 0. */
  rollDegrees?: number
  /** Clearance translation in target-socket local axes; default zero. */
  offset?: Vec3
}

/** Solved pose echoed by a successful socket-fit preview. */
export interface SocketFitPreviewPlan {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

/** Why a socket-fit preview cannot solve, with a display message. */
export interface SocketFitPreviewFailure {
  kind: 'socket-fit'
  revision: ProjectRevision
  ok: false
  code: SocketFitErrorCode
  field: string
  message: string
}

/** Successful socket-fit preview with pre-fit differences and the plan. */
export interface SocketFitPreviewSuccess {
  kind: 'socket-fit'
  revision: ProjectRevision
  ok: true
  movingRootId: string
  movingSocketId: string
  targetSocketId: string
  movingRole: string
  targetRole: string
  /** World distance the moving socket origin must travel to mate. */
  distanceM: number
  /** Degrees the moving assembly must rotate to mate (0..180). */
  angleDegrees: number
  /** Authored socket spans; difference is moving minus target, null if absent. */
  span: SocketSpanReport
  rollDegrees: number
  /** Parent-local pose of the moving root; authored scale preserved. */
  plan: SocketFitPreviewPlan
  changed: boolean
  /** Verified post-fit world residual. */
  residual: { distanceM: number; angleDegrees: number }
}

/** Result of a socket-fit query. */
export type SocketFitPreviewResult =
  | SocketFitPreviewSuccess
  | SocketFitPreviewFailure

/**
 * Read-only impact preview for one filtered bulk part scope (aff.4).
 * Resolves the scope exactly like `bulk-edit-parts` and reports the matched
 * parts in document order with bounded hidden/locked id lists, so a caller
 * can review matches and view-state blockers before an edit. Echo the
 * returned revision as `previewRevision`. Never mutates the document,
 * revision, selection or undo history.
 */
export interface BulkEditPreviewQuery {
  kind: 'bulk-edit-preview'
  /** Explicit id list XOR group scope, plus an optional name filter. */
  scope: BulkPartScope
}

/**
 * Result of a bulk-edit-preview query. `partIds` and the hidden/locked lists
 * are bounded to {@link MAX_BULK_EDIT_PREVIEW_IDS} entries; `partCount`,
 * `hiddenPartCount` and `lockedPartCount` are exact. `mappedFaceCount` counts
 * matched faces whose `set-part` recolor would be skipped.
 */
export interface BulkEditPreviewResult {
  kind: 'bulk-edit-preview'
  revision: ProjectRevision
  /** Exact matched part count in document order. */
  partCount: number
  /** Matched part ids in document order, bounded. */
  partIds: string[]
  /** Faces carried by every matched part. */
  faceCount: number
  /** Matched faces with a texture mapping (recolor leaves these untouched). */
  mappedFaceCount: number
  /** Hidden matched part ids in document order, bounded. */
  hiddenPartIds: string[]
  /** Exact hidden matched total before the bounded list. */
  hiddenPartCount: number
  /** Locked matched part ids in document order, bounded. */
  lockedPartIds: string[]
  /** Exact locked matched total before the bounded list. */
  lockedPartCount: number
}

/**
 * Read-only preflight of one edit batch against the real synchronous
 * planner. The commands are validated exactly like an `apply_edits` request
 * (`dslVersion` 1, the same envelope and command paths), then planned on a
 * discarded working document. The result reports the resulting scene counts,
 * configured batch limits, generated-expansion totals, affected-id totals and
 * decoded texture bytes, or the exact planner issues an apply would return.
 * `revision` must equal the committed revision; a stale request returns
 * `stale-revision` and the current revision. A busy editor returns the same
 * `editor-busy` issue as apply. Worker-only commands (`weld-parts`) cannot be
 * planned synchronously, so they reject with `complete: false` and an
 * explicit `unsupported` list before planning. Nothing is mutated: the
 * document, revision, selection, caches, undo/redo history and dirty state do
 * not move.
 */
export interface EditBatchPreflightQuery {
  kind: 'edit-batch-preflight'
  /** Revision the batch intends to apply to. Must equal the current revision. */
  baseRevision: ProjectRevision
  /**
   * Legacy single-batch commands; validated exactly as an apply envelope.
   * Mutually exclusive with `chunks`.
   */
  commands?: EditCommand[]
  /**
   * Ordered transaction chunks planned on one discarded working document
   * with shared aggregate accounting. Exactly one of `commands` or `chunks`
   * must be present.
   */
  chunks?: EditBatchChunk[]
}

/** Configured per-batch limits reported by a preflight. */
export interface EditBatchPreflightLimits {
  maxCommands: number
  /** Maximum chunks in one transaction envelope. */
  maxChunks: number
  maxExpansionFacesPerCommand: number
  maxGeneratedParts: number
  maxGeneratedFaces: number
  maxExpansionWork: number
  maxSmoothWork: number
  maxConformWork: number
}

/** Document counts and decoded texture bytes on one side of a preflight. */
export interface EditBatchPreflightCounts {
  partCount: number
  groupCount: number
  faceCount: number
  vertexCount: number
  clipCount: number
  textureCount: number
  materialCount: number
  /** Decoded RGBA bytes: width * height * 4 summed over every texture. */
  textureBytes: number
}

/** Gross generated geometry charged by the shared expansion ledger. */
export interface EditBatchPreflightExpansion {
  generatedParts: number
  generatedFaces: number
  generatedVertices: number
  /** generatedParts + generatedFaces + generatedVertices. */
  work: number
}

/** Totals of the ids an applied batch would report as affected. */
export interface EditBatchPreflightAffectedCounts {
  partCount: number
  faceCount: number
  groupCount: number
  clipCount: number
  textureCount: number
  materialCount: number
  cameraCount: number
  vertexCount: number
  sharedRigChanged: boolean
}

/** A worker-only command the synchronous preflight cannot plan. */
export interface EditBatchPreflightUnsupportedCommand {
  /** Zero-based command index; across chunks for a transaction. */
  index: number
  type: string
  reason: 'worker-only'
  /** Exact envelope path, e.g. `commands[2]` or `chunks[1].commands[3]`. */
  path?: string
}

/** Successful preflight with complete cost estimates. */
export interface EditBatchPreflightSuccess {
  paletteSkips?: EditBatchAffectedIds['paletteSkips']
  repeat?: {
    sourceClipId: string
    clipId: string
    selectedTrackCount: number
    generatedKeyCount: number
    endFrame: number
    omitted: { model: number; camera: number; cuts: number; markers: number; texture: number }
    unselectedAnimatedParentIds: string[]
    omittedParentCount: number
  }
  kind: 'edit-batch-preflight'
  ok: true
  /** Current committed revision the query was pinned to. */
  revision: ProjectRevision
  /** True: every command was planned synchronously. */
  complete: true
  commandCount: number
  /** Number of chunks; present only for a transaction preflight. */
  chunkCount?: number
  limits: EditBatchPreflightLimits
  before: EditBatchPreflightCounts
  /** Counts after the planned batch; equal to apply's resulting totals. */
  planned: EditBatchPreflightCounts
  expansion: EditBatchPreflightExpansion
  /** Cumulative modifier work charged by iterative commands. */
  modifierWork: number
  affected: EditBatchPreflightAffectedCounts
  /** Applied camera key/binding receipts the batch would report (FL8.15). */
  cameraEdits?: CameraEditReceipt[]
}

/** Rejected preflight; issues match the apply path for the same envelope. */
export interface EditBatchPreflightFailure {
  kind: 'edit-batch-preflight'
  ok: false
  /** False: no complete estimate is available. */
  complete: false
  code: EditBatchFailureCode
  /** Current committed revision. */
  revision: ProjectRevision
  commandCount: number
  /** Number of chunks; present only for a transaction preflight. */
  chunkCount?: number
  limits: EditBatchPreflightLimits
  /** Schema or planner issues, empty only for `stale-revision`. */
  issues: EditDslIssue[]
  /** Worker-only commands that blocked planning, when present. */
  unsupported?: EditBatchPreflightUnsupportedCommand[]
}

/** Result of an edit-batch-preflight query. */
export type EditBatchPreflightResult =
  | EditBatchPreflightSuccess
  | EditBatchPreflightFailure

/**
 * Maximum ids echoed per id list in one weld-preview impact. Counts remain
 * exact when a list is capped and `idListsTruncated` flags the cap.
 */
export const MAX_WELD_PREVIEW_IDS = 64

/**
 * Read-only weld consequence preview for one `weld-parts` command pinned to
 * the inspected revision. Runs the same asynchronous desktop worker candidate
 * path as `apply_edits` (including the same selection, lock, visibility,
 * keyed, solid, exterior and paint-bake checks), then discards the candidate
 * after measuring removed/retained part and texture ids, geometry counts,
 * paint mapping counts, face material assignment changes, relief conflicts and
 * affected animation. A blocked preview returns the exact native planner
 * issue codes and omits the impact predictions; it never clears relief, keys or
 * any other authored data. Applying still requires a separate explicit
 * `apply_edits` request with full validation; the preview never mutates the
 * document, revision, selection, history, caches or dirty state.
 */
export interface WeldPreviewQuery {
  kind: 'weld-preview'
  /** Revision the command intends to apply to. Must equal the current revision. */
  baseRevision: ProjectRevision
  /** One canonical weld-parts command, validated and planned exactly as apply. */
  command: WeldPartsCommand
}

/** Geometry counts before (all selected inputs) and after (destination). */
export interface WeldPreviewGeometryCounts {
  partCount: number
  faceCount: number
  /** Fan-equivalent count: sum of max(0, face vertexCount - 2). */
  triangleCount: number
  vertexCount: number
}

/** Measured geometry impact of one successful weld candidate. */
export interface WeldPreviewGeometryImpact {
  before: WeldPreviewGeometryCounts
  after: WeldPreviewGeometryCounts
  /** after minus before for each count. */
  faceDelta: number
  triangleDelta: number
  vertexDelta: number
}

/** Paint mapping counts on the candidate destination mesh. */
export interface WeldPreviewPaintImpact {
  /** Destination faces left as solid base-colour faces. */
  solidFaceCount: number
  /** Destination faces mapped directly to an existing source texture. */
  textureFaceCount: number
  /** Destination faces baked onto a new generated sheet. */
  bakedFaceCount: number
}

/** Face material assignment changes across the affected source faces. */
export interface WeldPreviewMaterialImpact {
  beforeAssignedFaceCount: number
  afterAssignedFaceCount: number
  /** Unique sorted material ids assigned on selected source faces. */
  beforeMaterialIds: string[]
  /** Unique sorted material ids assigned on candidate destination faces. */
  afterMaterialIds: string[]
  /** Sorted ids removed from affected faces (before not after). */
  removedMaterialIds: string[]
  /** Sorted ids added to affected faces (after not before). */
  addedMaterialIds: string[]
  /** Project material record counts; weld never creates or deletes records. */
  materialRecordCountBefore: number
  materialRecordCountAfter: number
}

/** Relief conflict and preservation facts for the candidate. */
export interface WeldPreviewReliefImpact {
  /** Source textures with relief that would block a bake (empty when ready). */
  conflictingTextureIds: string[]
  /** Normal-mapped textures retained by the candidate without reprojection. */
  retainedNormalMapTextureIds: string[]
}

/** Animation inventory: affected tracks/keys stay zero on a ready preview. */
export interface WeldPreviewAnimationImpact {
  affectedClipIds: string[]
  affectedClipCount: number
  affectedTrackCount: number
  affectedKeyCount: number
  /** Clip, track and key counts preserved byte-for-byte by the candidate. */
  preservedClipCount: number
  preservedTrackCount: number
  preservedKeyCount: number
}

/** Bounded measured consequences of a ready weld candidate. */
export interface WeldPreviewImpact {
  destinationId: string
  /** Selected inputs kept (the destination). */
  retainedPartIds: string[]
  /** Selected inputs consumed into the destination. */
  removedPartIds: string[]
  retainedPartCount: number
  removedPartCount: number
  /** New candidate texture ids (for example a baked sheet). */
  addedTextureIds: string[]
  /** Source texture ids pruned because no surviving face references them. */
  removedTextureIds: string[]
  /** Source texture ids still present in the candidate. */
  retainedTextureIds: string[]
  /** True when any bounded id list was capped at MAX_WELD_PREVIEW_IDS. */
  idListsTruncated: boolean
  geometry: WeldPreviewGeometryImpact
  paint: WeldPreviewPaintImpact
  materials: WeldPreviewMaterialImpact
  relief: WeldPreviewReliefImpact
  animation: WeldPreviewAnimationImpact
}

/** Ready weld preview with measured, discardable candidate impact. */
export interface WeldPreviewSuccess {
  kind: 'weld-preview'
  ok: true
  status: 'ready'
  /** Current committed revision the query was pinned to. */
  revision: ProjectRevision
  baseRevision: ProjectRevision
  command: WeldPartsCommand
  impact: WeldPreviewImpact
}

/**
 * Blocked weld preview. `blockers` reuse native planner/worker issue codes
 * and paths; impact predictions are intentionally absent.
 */
export interface WeldPreviewFailure {
  kind: 'weld-preview'
  ok: false
  status: 'blocked'
  code: EditBatchFailureCode
  revision: ProjectRevision
  baseRevision: ProjectRevision
  blockers: EditDslIssue[]
}

/** Result of a weld-preview query. */
export type WeldPreviewResult = WeldPreviewSuccess | WeldPreviewFailure

/**
 * Read-only primitive-segments preview for one scope. Scope, paging and
 * batched traversal mirror `simplify-preview`: by default at most
 * {@link MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS} scoped parts, else
 * `primitive-segments-scope-too-large`; with `batched: true` any scope
 * size pages deterministically with at most {@link MAX_PREVIEW_BATCH_PARTS}
 * classifications, 64 rows / {@link MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES}
 * bytes per call, page-local `totals` and a continuation token pinning
 * revision, query and project identity. `segments` is REQUIRED and must be
 * 8, 16 or 32 — the builder's supported set, identical for cylinder, tube
 * and sphere, so the per-part `segments-out-of-range` skip is
 * unreachable through validated queries and exists only to keep the
 * reason enum closed if builder ranges ever diverge. Classification
 * runs rebuild-recognition on copies; nothing is mutated.
 */
export interface PrimitiveSegmentsPreviewQuery {
  kind: 'primitive-segments-preview'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Target radial segments: 8, 16 or 32. */
  segments: RoundPrimitiveSegments
  /**
   * Opt into bounded batched traversal for deterministic whole-scope
   * analysis beyond the default 512-part preview cap. Page `totals` are
   * page-local; continuation is pinned through `cursor.token`.
   */
  batched?: boolean
  cursor?: SceneInspectionCursor
}

/**
 * Why a scoped part is skipped by a primitive-segments preview (and
 * strict-rejected by a `set-primitive-segments` apply), in precedence
 * order: host hidden/locked first, then paint guards
 * (`mapped-paint`, `nonuniform-material`, `painted-mesh`), then
 * recognition (`unsupported-kind` when no primitive topology matches,
 * `edited-mesh` when a round-primitive topology matches by count but
 * not by content).
 */
export type PrimitiveSegmentsSkipReason =
  /** Host view-state hidden flag (`PartViewState.hiddenPartIds`). */
  | 'hidden'
  /** Host view-state lock (`PartViewState.lockedPartIds`). */
  | 'locked'
  /** Any face carries a texture mapping; paint cannot remap safely. */
  | 'mapped-paint'
  /** Faces carry more than one distinct `materialId` (null counts). */
  | 'nonuniform-material'
  /** Solid faces carry more than one distinct base colour. */
  | 'painted-mesh'
  /**
   * Faces carry differing authored appearance settings (`emissive`,
   * `unlit`, `mapTint`, alpha fields, including absent-vs-present). A
   * rebuild cannot preserve both, so the part is skipped.
   */
  | 'nonuniform-appearance'
  /** Mesh matches no known primitive topology (recognized non-round kinds included). */
  | 'unsupported-kind'
  /** Round-primitive counts match a builder, but content differs (edited geometry/topology/flags). */
  | 'edited-mesh'
  /**
   * Target segments outside the kind's builder-supported range.
   * Unreachable while every round kind shares {8, 16, 32} and the
   * validator enforces that set globally; kept for enum closure.
   */
  | 'segments-out-of-range'

/** Before/after mesh aggregates for one primitive-segments preview row. */
export interface PrimitiveSegmentsPartCounts {
  /** Face count (polygons). */
  polygons: number
  /** Sum of per-face `max(0, vertexCount - 2)` — the fan-equivalent rendered trianglecount, matching GLB triangulation. */
  triangles: number
  /** Mesh vertex count. */
  vertices: number
}

/**
 * One scoped part's primitive-segments preview row, in document order.
 * `primitiveKind` is the recognized builder kind when one was
 * identified (round kinds for eligible/unchanged/edited rows, the
 * matched non-round kind for `unsupported-kind` rows where counts
 * identify one); `currentSegments` is present for round kinds.
 * `after` is present unless skipped. `savedTriangles` is
 * `before.triangles - after.triangles` (negative when increasing
 * resolution, 0 for skipped rows).
 */
export interface PrimitiveSegmentsPreviewRow {
  partId: string
  name: string
  status: 'eligible' | 'skipped' | 'unchanged'
  /** Present only when `status` is `'skipped'`. */
  skipReason?: PrimitiveSegmentsSkipReason
  /** Present when a primitive topology was recognized. */
  primitiveKind?: PrimitiveKind
  /** Present for recognized round kinds. */
  currentSegments?: RoundPrimitiveSegments
  before: PrimitiveSegmentsPartCounts
  /** Present unless `status` is `'skipped'`. */
  after?: PrimitiveSegmentsPartCounts
  savedTriangles: number
}

/**
 * Primitive-segments totals for the preview scope (default mode) or the
 * returned page rows (batched mode). Triangle sums cover the non-skipped
 * parts only; skipped geometry is never predicted savings. When
 * `skippedCount > 0`, `skipReasonCounts` aggregates skipped parts by reason
 * so zero-savings results separate skipped geometry from `unchangedCount`.
 */
export interface PrimitiveSegmentsPreviewTotals {
  beforeTriangles: number
  afterTriangles: number
  /** `beforeTriangles - afterTriangles` (negative when increasing). */
  savedTriangles: number
  eligibleCount: number
  skippedCount: number
  unchangedCount: number
  /**
   * Skipped-part counts by reason in canonical reason order, present only
   * when `skippedCount > 0`. Sum with `unchangedCount` to explain zero
   * predicted savings (`savedTriangles === 0`).
   */
  skipReasonCounts?: Partial<Record<PrimitiveSegmentsSkipReason, number>>
}

/**
 * Result of a primitive-segments-preview query. Read-only. `batched: true`
 * marks batched traversal: `scopePartCount` is the exact full-scope part
 * count, `totals` cover only this page's rows, and the continuation cursor
 * carries a `token` pinning revision, query and project identity.
 */
export interface PrimitiveSegmentsPreviewResult {
  kind: 'primitive-segments-preview'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  /** Present only for batched traversal (`batched: true`). */
  batched?: true
  /** Exact full-scope part count; present only for batched traversal. */
  scopePartCount?: number
  rows: PrimitiveSegmentsPreviewRow[]
  totals: PrimitiveSegmentsPreviewTotals
  nextCursor: SceneInspectionCursor | null
}

/**
 * Read the bounded journal delta since a revision the caller already holds.
 *
 * `sinceRevision` is the revision of the caller's cache. `generation` is
 * the opaque token returned by an earlier changes result for that cache;
 * echoing it is what prevents a reused revision number after project
 * replacement (a fresh project sitting at the same revision) from aliasing
 * as an empty delta. Omitting it still works within one journal lineage:
 * a `sinceRevision` older than the retained journal horizon resyncs.
 * `cursor` pages the flattened delta rows pinned to the current revision,
 * exactly like the other paged queries.
 */
export interface ChangesInspectionQuery {
  kind: 'changes'
  /** Nonnegative safe-integer cache revision; future revisions resync. */
  sinceRevision: number
  /** Generation token from an earlier changes result for the same cache. */
  generation?: string
  cursor?: SceneInspectionCursor
}

/** Why a changes delta could not be expressed and the caller must resync. */
export type ChangesResyncReason =
  | 'project-replaced'
  | 'evicted-history'
  | 'unknown-revision'

/** One pre-existing face whose paint (pixels, mapping or base colour) changed. */
export interface SceneInspectionPaintChange {
  faceId: string
  partId: string
}

/**
 * Frames touched in the window for one clip target. Frames are the union of
 * created, modified and deleted key frames across the journal entries in
 * the window, sorted ascending; a frame deleted again inside the window is
 * still listed because it was touched, even though it is absent at the end.
 * Only clips present at both ends of the window appear here; created or
 * removed clips are reported through their clip id lists instead.
 */
export interface SceneInspectionKeyChange {
  clipId: string
  nodeId: string
  frames: number[]
}

/** Exact per-kind counts of one full changes delta, on every page. */
export interface ChangesInspectionTotals {
  createdPartCount: number
  modifiedPartCount: number
  removedPartCount: number
  createdGroupCount: number
  modifiedGroupCount: number
  removedGroupCount: number
  createdClipCount: number
  modifiedClipCount: number
  removedClipCount: number
  createdFaceCount: number
  modifiedFaceCount: number
  removedFaceCount: number
  createdTextureCount: number
  modifiedTextureCount: number
  removedTextureCount: number
  paintChangeCount: number
  keyChangeCount: number
}

/**
 * Net journal delta from `sinceRevision` to the page `revision`.
 *
 * Semantics, pinned by `sceneChanges.test.ts`:
 *
 * - Identity is `(generation, revision)`, never revision alone. A replaced
 *   project (or a fresh project reusing the same revision number) answers
 *   `resyncRequired: true` with `reason: 'project-replaced'` and every list
 *   empty, so no prior-project id can leak. Evicted history (including a
 *   since-revision older than the journal horizon, and a held page cursor
 *   whose window was evicted) answers `reason: 'evicted-history'`; a
 *   `sinceRevision` ahead of the current revision answers
 *   `reason: 'unknown-revision'`. Resync is a result, not a typed error,
 *   because it is an expected recoverable state and the response carries
 *   the current `revision`/`generation` the caller resyncs from; malformed
 *   shapes stay typed `invalid-arguments`, and a merely stale page cursor
 *   (window still retained) stays typed `stale-revision`.
 * - `resyncRequired: false` with `reason: null` is a complete delta; at
 *   `sinceRevision === revision` for the same generation it is the empty
 *   delta. Lists are the *net* effect across the window: created then
 *   removed inside the window appears in neither list, removed then
 *   recreated with the same id is modified. Modified means present at both
 *   ends with different content (transform, paint, keys, hierarchy, mesh).
 * - Pages slice one flattened row sequence (parts, groups, clips, faces,
 *   textures, then paint and key rows; created, modified, removed within
 *   each kind) bounded by the shared row/byte caps. `totals` always count
 *   the full delta, so a page's lists are partial exactly while
 *   `nextCursor` is non-null. The query is read-only.
 */
export interface ChangesInspectionResult {
  kind: 'changes'
  /** Committed revision the delta is pinned to. */
  revision: ProjectRevision
  /** Opaque journal generation token; echo it on the next changes query. */
  generation: string
  /** Echoed cache revision the delta was computed from. */
  sinceRevision: ProjectRevision
  /** True when the delta cannot be expressed; resync from a full read. */
  resyncRequired: boolean
  /** Resync cause, or null for a complete delta. */
  reason: ChangesResyncReason | null
  createdPartIds: string[]
  modifiedPartIds: string[]
  removedPartIds: string[]
  createdGroupIds: string[]
  modifiedGroupIds: string[]
  removedGroupIds: string[]
  createdClipIds: string[]
  modifiedClipIds: string[]
  removedClipIds: string[]
  createdFaceIds: string[]
  modifiedFaceIds: string[]
  removedFaceIds: string[]
  createdTextureIds: string[]
  modifiedTextureIds: string[]
  removedTextureIds: string[]
  /** Pre-existing faces whose paint changed in the window. */
  paintChanges: SceneInspectionPaintChange[]
  /** Per-target key frames touched in the window. */
  keyChanges: SceneInspectionKeyChange[]
  /** True when the stored Shared Rig declaration changed in the window. */
  sharedRigChanged: boolean
  /** Exact full-delta counts, identical on every page. */
  totals: ChangesInspectionTotals
  nextCursor: SceneInspectionCursor | null
}

/** List clips with an optional next-page cursor. */
export interface ClipsInspectionQuery {
  kind: 'clips'
  cursor?: SceneInspectionCursor
  /**
   * When true, each clip row carries `libraryEligibility` computed with the
   * same helper as the animation-library export. Absent or false preserves
   * the legacy clip row shape.
   */
  includeLibraryEligibility?: boolean
}

/** List named camera records with an optional next-page cursor (R15). */
export interface CamerasInspectionQuery {
  kind: 'cameras'
  /** Exact stored saved-camera id scope; omitted pages every camera. */
  cameraId?: string
  cursor?: SceneInspectionCursor
}

/**
 * Read the compact committed lighting snapshot (M01). Exact record:
 * `{ kind: 'lighting' }` only — no scope, cursor or field selection.
 * The reply is bounded by the authored light list (at most eight point
 * lights) and never carries geometry, face rows or pagination.
 */
export interface LightingInspectionQuery {
  kind: 'lighting'
}

/**
 * Page stored groups with parent-local transforms and pivot.
 *
 * Omit `parentGroupId` for every group in document order. Supply an exact
 * stored parent group id to list only its direct-child groups; set
 * `includeDescendants: true` (valid only with `parentGroupId`) to fold in all
 * descendant subgroups in document order. The parent group itself is never a
 * row. Unknown parent ids reject `unknown-group`; a valid parent with no
 * child groups returns an empty page.
 */
export interface GroupsInspectionQuery {
  kind: 'groups'
  /** Exact stored parent group id scope; omit for every stored group. */
  parentGroupId?: string
  /** With `parentGroupId` only: true includes all descendant subgroups. */
  includeDescendants?: boolean
  cursor?: SceneInspectionCursor
}

/** One stored group row with parent-local transforms and pivot. */
export interface SceneInspectionGroupRow {
  id: string
  name: string
  parentGroupId: string | null
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
}

/** Result of a paged groups inspection query. */
export interface GroupsInspectionResult {
  kind: 'groups'
  revision: ProjectRevision
  scope: {
    parentGroupId: string | null
    includeDescendants: boolean
  }
  items: SceneInspectionGroupRow[]
  nextCursor: SceneInspectionCursor | null
}

/**
 * List authored keys for one clip with an optional next-page cursor.
 *
 * Optional `nodeId` filters rows to one exact stored part or group before
 * counting and paging; `includeDescendants: true` (valid only with `nodeId`)
 * folds a group's descendant groups and parts into the filter. Unknown
 * filtered node ids reject `unknown-node`. Filtered rows always report
 * `authoredScale`; omitting `nodeId` preserves the legacy unfiltered response
 * and row shape.
 */
export interface KeysInspectionQuery {
  kind: 'keys'
  clipId: string
  /** Exact stored part or group id filter applied before counting and paging. */
  nodeId?: string
  /** Exact stored ids to include; mutually exclusive with nodeId and includeDescendants. */
  nodeIds?: string[]
  /** Unique transform channels to include; defaults to all three. */
  channels?: Array<'position' | 'rotation' | 'scale'>
  /** With `nodeId` only: true folds descendant groups and parts into the filter. */
  includeDescendants?: boolean
  cursor?: SceneInspectionCursor
}

/** Read one texture's named paint layout, lock flag and digest. */
export interface SheetLayoutInspectionQuery {
  kind: 'sheet-layout'
  textureId: string
}

/** Caller-supplied limits for the asset-check query. */
export interface AssetCheckLimitsInput {
  maxSpanM?: number
  maxMeshes?: number
  maxSurfaces?: number
  maxTriangles?: number
  maxMaterials?: number
  maxTextures?: number
}

/** Read-only placement/fit/export validation of one asset root. */
export interface AssetCheckInspectionQuery {
  kind: 'asset-check'
  rootGroupId: string
  limits?: AssetCheckLimitsInput
  /** Clip selection scoping animation-library delivery eligibility. */
  selectedClipIds?: string[]
  mode?: 'model-with-animations' | 'model-only' | 'animation-library'
}

/** Caller capability profile for the skin-authoring discovery query (A3). */
export type SkinAuthoringProfile = 'full' | 'limited' | 'legacy'

/**
 * Bounded game-asset authoring discovery/diagnostics (A3): operation
 * catalog for the caller profile plus paged per-part skin summaries
 * (counts/joint names only, never per-vertex rows). Read-only; no
 * filesystem fields — native picking stays with the picker-only tools.
 */
export interface SkinAuthoringInspectionQuery {
  kind: 'skin-authoring'
  /** Exact stored part scope; mutually exclusive with groupId. */
  partId?: string
  /** Exact stored group scope; direct-child parts unless includeDescendants. */
  groupId?: string
  includeDescendants?: boolean
  /** Committed clip to sample (track/key counts only); frame requires it. */
  clipId?: string
  frame?: number
  profile?: SkinAuthoringProfile
  cursor?: SceneInspectionCursor
}

/** One operation-catalog row of a skin-authoring result. */
export interface SkinAuthoringOperation {
  id: string
  via: string
  available: boolean
  unavailableReason: string | null
}

/** One paged per-part skin summary row (no per-vertex weight rows). */
export interface SkinAuthoringPartSummary {
  partId: string
  skinned: boolean
  family: { namespace: string; profile: string; revision: number } | null
  rowCount: number
  joints: string[]
  vertexCount: number
  faceCount: number
  procedural: boolean
  diagnostics: Array<{ code: string; message: string }>
}

/** Result of a skin-authoring inspection query. */
export interface SkinAuthoringInspectionResult {
  kind: 'skin-authoring'
  revision: ProjectRevision
  profile: SkinAuthoringProfile
  totals: {
    partCount: number
    skinnedPartCount: number
    hasSharedRig: boolean
    clipCount: number
  }
  operations: SkinAuthoringOperation[]
  items: SkinAuthoringPartSummary[]
  clipSample: {
    clipId: string
    frame: number | null
    endFrame: number
    trackCount: number
    keyCount: number
    nodeIds: string[]
    truncated: boolean
  } | null
  nextCursor: SceneInspectionCursor | null
}

/** Analyze one texture's UV layout: flags, texel density, overlaps. */
export interface UvLayoutInspectionQuery {
  kind: 'uv-layout'
  textureId: string
  cursor?: SceneInspectionCursor
}

/**
 * Resolve the texture and paint bounds for one face. Exactly one target:
 * a stored `faceId`, or a semantic `faceRef` resolved against the
 * committed document (N03).
 */
export interface FacePaintInspectionQuery {
  kind: 'face-paint'
  /** Exact stored id of a globally unique face. Exactly one of `faceId`/`faceRef`. */
  faceId?: string
  /** Semantic primitive face reference, mutually exclusive with `faceId` (N03). */
  faceRef?: FaceRef
}

/** Which topology row family a part-topology query returns. */
export type PartTopologyElement = 'vertices' | 'edges' | 'faces'

/**
 * List one part's vertices, canonical edges or ordered face loops.
 * `partId` and `element` select the row set; `cursor` pages it, so callers
 * reuse the same part and element with the returned cursor.
 */
export interface PartTopologyInspectionQuery {
  kind: 'part-topology'
  /** Exact stored part id whose mesh is inspected. */
  partId: string
  element: PartTopologyElement
  cursor?: SceneInspectionCursor
}

/**
 * Find world-space intersections between parts.
 *
 * When `nodeIds` is present, every listed part is checked against the whole
 * scene (including the other listed parts) and pairs are deduplicated. Omit it
 * to check every part against every other part. `cursor` pages the ordered,
 * unique pair rows.
 */
/** Read the declared Shared Rig: readiness, carrier paths and diagnostics. */
export interface SharedRigInspectionQuery {
  kind: 'shared-rig'
  cursor?: SceneInspectionCursor
}

export interface IntersectionsInspectionQuery {
  kind: 'intersections'
  /** Exact stored part ids to scope; omit to include every part. */
  nodeIds?: string[]
  cursor?: SceneInspectionCursor
}

/**
 * Read-only contact graph and per-assembly cost ranking for one scope
 * (2qk.3). Scope resolution is the scoped geometry semantics: omit both
 * ids for the whole scene, `partId` for one part, or `groupId` for
 * direct-child parts (`includeDescendants: true` folds in descendant
 * subgroups). A transformed-bounds broad phase expanded by `nearGap`
 * selects candidate pairs; a triangle-level narrow phase confirms exact
 * contact within `tolerance`, near gaps within `nearGap`, and deliberate
 * clearances where AABBs overlap but the meshes do not. Only contact
 * pairs become graph edges. `anchorIds` names scoped parts expected to
 * stay attached; unanchored components and isolated parts are reported
 * for review. Pose sampling follows the spatial rules (`clipId` requires
 * `frame`; a bare `frame` samples every committed clip with clamping).
 * The search is bounded by pair and triangle budgets; truncation is
 * explicit rather than silently complete. `cursor` pages the pair and
 * ranked assembly lists together, pinned to this revision. Read-only:
 * the committed document, revision, selection and undo history are
 * never changed.
 */
export interface ContactGraphInspectionQuery {
  kind: 'contact-graph'
  /** Exact stored group id scope; direct-child parts unless `includeDescendants` is true. */
  groupId?: string
  /** Exact stored part id scope; mutually exclusive with `groupId`. */
  partId?: string
  /** With `groupId` only: true includes parts in descendant subgroups. Defaults false. */
  includeDescendants?: boolean
  /** Scoped part ids expected to stay connected; at most 64, default none. */
  anchorIds?: string[]
  /** World-unit contact tolerance, finite and nonnegative. Defaults 0. */
  tolerance?: number
  /** World-unit near-gap threshold, finite, nonnegative and at least `tolerance`. Defaults 0.05. */
  nearGap?: number
  /** Committed clip to sample; requires `frame`. */
  clipId?: string
  /** Exact frame to sample; with `clipId` it must lie within the clip. */
  frame?: number
  cursor?: SceneInspectionCursor
}

/** Discriminated union of every accepted inspection query. */
export type SceneInspectionQuery =
  | SummaryInspectionQuery
  | GroupsInspectionQuery
  | ReliefPagesInspectionQuery
  | PartsInspectionQuery
  | FacesInspectionQuery
  | GeometryInspectionQuery
  | ExportBudgetInspectionQuery
  | ViewportStatsInspectionQuery
  | NodeMetadataInspectionQuery
  | SpatialInspectionQuery
  | MotionAnalysisInspectionQuery
  | SurfaceAnalysisInspectionQuery
  | SolidPaletteInspectionQuery
  | ColorConsolidationProposalQuery
  | ScreenLayoutInspectionQuery
  | MaterialsInspectionQuery
  | InstancesInspectionQuery
  | { kind: 'simplify-job'; targetRatio?: number; rankSavings?: boolean; action: 'start' | 'status' | 'result' | 'cancel'; jobId?: string; offset?: number; partId?: string; groupId?: string; includeDescendants?: boolean }
  | SimplifyPreviewQuery
  | PackPreviewQuery
  | DeleteGroupPreviewQuery
  | SocketFitQuery
  | BulkEditPreviewQuery
  | EditBatchPreflightQuery
  | WeldPreviewQuery
  | PrimitiveSegmentsPreviewQuery
  | ChangesInspectionQuery
  | ClipsInspectionQuery
  | { kind: 'clip-track-summary'; clipId: string; cursor?: SceneInspectionCursor }
  | CamerasInspectionQuery
  | CameraKeysInspectionQuery
  | LightingInspectionQuery
  | KeysInspectionQuery
  | FacePaintInspectionQuery
  | SheetLayoutInspectionQuery
  | UvLayoutInspectionQuery
  | AssetCheckInspectionQuery
  | SkinAuthoringInspectionQuery
  | IntersectionsInspectionQuery
  | ContactGraphInspectionQuery
  | SharedRigInspectionQuery
  | PartTopologyInspectionQuery
  | AnimationPreviewQuery
  | ShotPlanInspectionQuery

export interface ClipTrackSummaryResult {
  kind: 'clip-track-summary'
  revision: ProjectRevision
  clipId: string
  endFrame: number
  loop: boolean
  lanes: { model: number; camera: number; cuts: number; markers: number; texture: number }
  items: Array<{
    nodeId: string
    keyCount: number
    hasStart: boolean
    hasEnd: boolean
    closed: boolean
  }>
  nextCursor: SceneInspectionCursor | null
}

/** Result of a clips inspection query. */
export interface ClipsInspectionResult {
  kind: 'clips'
  revision: ProjectRevision
  fps: typeof ANIMATION_FPS
  items: SceneInspectionClip[]
  nextCursor: SceneInspectionCursor | null
}

/**
 * One named camera row (R15): effective pose/lens resolved with the
 * fixed-camera defaults (up +Y, projection from lens fields,
 * perspective FOV 45). Lens fields are null when inapplicable.
 * `isDefault` is false until a default-camera mechanism designates
 * one (R08); it is carried explicitly so consumers need not guess.
 */
export interface SceneInspectionCameraRow {
  id: string
  name: string
  position: Vec3
  target: Vec3
  up: Vec3
  projection: 'perspective' | 'orthographic'
  fovDegrees: number | null
  orthoHeight: number | null
  isDefault: boolean
  /** True when presentation.outputCameraId names this record (FL8.4). */
  isOutput: boolean
  /** Authored lock flag (FL8.4); absent means unlocked. */
  locked: boolean
  /** Normalized framing shift, or null when unshifted (FL8.4). */
  shift: { x: number; y: number } | null
  /** Manual depth planes, or null when automatic (FL8.4). */
  near: number | null
  far: number | null
}

/** Result of a cameras inspection query. */
export interface CamerasInspectionResult {
  kind: 'cameras'
  revision: ProjectRevision
  items: SceneInspectionCameraRow[]
  nextCursor: SceneInspectionCursor | null
}

/**
 * Scoped read of one saved camera's node binding and clip camera-key lane
 * (FL8.15). cameraId is required; clipId scopes the key lane (omitted returns
 * no keys). Optional frame requires clipId and adds the resolved sampled world
 * pose for that frame. Keys page at the shared 64-row cursor cap; each page
 * names cameraId, clipId, selected frames and coordinate space.
 */
export interface CameraKeysInspectionQuery {
  kind: 'camera-keys'
  cameraId: string
  clipId?: string
  /** Nonnegative frame inside the clip; requires clipId. */
  frame?: number
  cursor?: SceneInspectionCursor
}

/** One stored camera key row in its stored coordinate space. */
export interface SceneInspectionCameraKey {
  cameraId: string
  clipId: string
  frame: number
  coordinateSpace: CameraKeyCoordinateSpace
  eye: Vec3
  rotation: Quaternion
  focus: number
  fovDegrees: number | null
  orthoHeight: number | null
  shift: CameraFramingShift | null
  hold: number
  easing: 'linear' | 'eased'
}

/** Resolved world-space camera sample at an inspected clip/frame. */
export interface SceneInspectionCameraSample {
  cameraId: string
  clipId: string
  frame: number
  coordinateSpace: 'world'
  source: 'keys' | 'record'
  eye: Vec3
  rotation: Quaternion
  target: Vec3
  up: Vec3
  focus: number
  projection: 'perspective' | 'orthographic'
  fovDegrees: number | null
  orthoHeight: number | null
  shift: CameraFramingShift
}

/** Result of a camera-keys scoped inspection query. */
export interface CameraKeysInspectionResult {
  kind: 'camera-keys'
  revision: ProjectRevision
  cameraId: string
  clipId: string | null
  /** Coordinate space stored keys use for this camera. */
  coordinateSpace: CameraKeyCoordinateSpace
  /** Stored node binding cloned, or null when unbound. */
  binding: CameraBindingRecord | null
  /** Selected key frames on this page, plus scope ids. */
  keySelection: {
    cameraId: string
    clipId: string | null
    frames: number[]
  }
  items: SceneInspectionCameraKey[]
  /** Resolved world sample when clipId and frame were supplied, else null. */
  sampled: SceneInspectionCameraSample | null
  nextCursor: SceneInspectionCursor | null
}

/**
 * Authored lighting exactly as stored (M01): cloned and present-only.
 * A field appears only when the committed presentation carries it, so
 * an absent record never gains a fabricated default here; defaults
 * live solely in {@link LightingEffectiveInspection}. Colours are the
 * stored sRGB byte triples.
 */
export interface LightingAuthoredInspection {
  /** Stored dithered-lighting flag; absent means the legacy default (true). */
  ditheredLighting?: boolean
  /** Stored grain profile; absent means the legacy shading path even when enabled. */
  grain?: GrainRecord
  /** Stored direction space; only `'camera'` is ever stored (absent = world). */
  directionSpace?: 'camera'
  /** Stored ambient light record. */
  ambient?: AmbientPresentationLight
  /** Stored directional (key) light record, direction as authored (not normalized). */
  directional?: DirectionalPresentationLight
  /** Stored point lights in authored order, ids included; present only when authored. */
  pointLights?: PointLightRecord[]
  /** Stored glow flag; absent means the legacy default (false). */
  glow?: boolean
}

/**
 * Lighting resolved over the legacy defaults (M01), mirroring the
 * shared viewport rig resolution. `enabled` is the stored flag or the
 * legacy true. `grain` is null for a legacy (absent) profile. `space`
 * is the stored direction space or `'world'`; `direction` is the key
 * direction normalized in that space (no camera-relative conversion
 * is applied on inspection) and repeats as
 * `directional.direction`. Default key: white ×1 along the normalized
 * legacy direction. Default ambient: white ×0, with `ambientFloor`
 * 0.24; an authored ambient record sets the floor to 0. `pointLights`
 * is the authored list cloned, or an empty array when absent. Colours
 * are sRGB bytes.
 */
export interface LightingEffectiveInspection {
  /** Effective dithered-lighting enabled flag. */
  enabled: boolean
  /** Effective grain profile, or null for legacy shading. */
  grain: GrainRecord | null
  /** Effective key-light space: the basis `direction` is expressed in. */
  space: 'world' | 'camera'
  /** Normalized effective key direction, in `space`. */
  direction: Vec3
  /** Effective directional light: resolved colour/intensity and normalized direction. */
  directional: DirectionalPresentationLight
  /** Effective ambient light over the white ×0 default. */
  ambient: AmbientPresentationLight
  /** Legacy ambient floor (0.24), or 0 when an ambient record is authored. */
  ambientFloor: number
  /** Effective point lights (authored clones); empty array when absent. */
  pointLights: PointLightRecord[]
  /** Effective glow flag (stored flag or legacy false). */
  glow: boolean
}

/** Result of a lighting inspection query: authored and effective snapshots. */
export interface LightingInspectionResult {
  kind: 'lighting'
  revision: ProjectRevision
  authored: LightingAuthoredInspection
  effective: LightingEffectiveInspection
}

/** Result of a keys inspection query. */
export interface KeysInspectionResult {
  kind: 'keys'
  revision: ProjectRevision
  clipId: string
  items: SceneInspectionKey[]
  nextCursor: SceneInspectionCursor | null
}

/** Result of a sheet-layout inspection query. */
export interface SheetLayoutInspectionResult {
  kind: 'sheet-layout'
  revision: ProjectRevision
  textureId: string
  /** Named regions + lock flag, or null when the texture has no layout. */
  layout: TextureLayout | null
  /**
   * Layout-geometry digest (dimensions, ordered face references/UVs,
   * regions; pixels and the lock flag excluded). Computed whenever the
   * texture exists, with or without a layout.
   */
  digest: string | null
}

/** One face row of a uv-layout result. */
export interface UvLayoutFaceRow {
  partId: string
  faceId: string
  outOfRange: boolean
  degenerate: boolean
  texelsPerWorldUnit: number | null
}

/** One positive-area UV overlap pair of a uv-layout result. */
export interface UvLayoutOverlapPair {
  faceA: { partId: string; faceId: string }
  faceB: { partId: string; faceId: string }
  areaPx: number
}

/** Result of a uv-layout inspection query. */
export interface UvLayoutInspectionResult {
  kind: 'uv-layout'
  revision: ProjectRevision
  textureId: string
  width: number
  height: number
  layout: TextureLayout | null
  digest: string | null
  totals: {
    faceCount: number
    outOfRangeCount: number
    degenerateCount: number
    overlapPairCount: number
    pairsChecked: number
    truncated: boolean
  }
  faces: UvLayoutFaceRow[]
  overlaps: UvLayoutOverlapPair[]
  nextCursor: SceneInspectionCursor | null
}

/** One check row of an asset-check result. */
export interface AssetCheckItem {
  id: string
  status: 'pass' | 'fail' | 'skipped' | 'incomplete' | 'unavailable'
  message: string
  nodeIds: string[]
  totalCount: number
}

/** Export-limits measurement state/scope/counts of an asset-check result. */
export interface AssetCheckMeasurementSummary {
  state: 'measured' | 'skipped' | 'unavailable'
  scope: 'selected-root' | 'delivered-document'
  coverage: 'full' | 'partial'
  meshes: number | null
  surfaces: number | null
  deliveredMeshes: number | null
  deliveredSurfaces: number | null
  limits: { maxMeshes?: number; maxSurfaces?: number }
  exceededFields: Array<'maxMeshes' | 'maxSurfaces'>
  reason?: string
}

/** One bounded diagnostic of an asset-check result. */
export interface AssetCheckDiagnostic {
  code: string
  message: string
  nodeIds?: string[]
}

/** Result of an asset-check inspection query. */
export interface AssetCheckInspectionResult {
  kind: 'asset-check'
  revision: ProjectRevision
  rootGroupId: string
  assetId: string | null
  pass: boolean
  coverage: 'full' | 'partial'
  measurement: AssetCheckMeasurementSummary
  checks: AssetCheckItem[]
  diagnostics: AssetCheckDiagnostic[]
  /** R6 shared game-delivery planner result (additive; see gameDeliveryCheck.ts). */
  delivery?: unknown
}

/** Result of a face-paint inspection query. */
export interface FacePaintInspectionResult {
  kind: 'face-paint'
  revision: ProjectRevision
  faceId: string
  partId: string
  texture: SceneInspectionTexture | null
  paintBounds: SceneInspectionBounds | null
}

/** Whether a pair only overlaps by AABB or has confirmed triangles. */
export type SceneInspectionIntersectionStatus = 'intersecting' | 'aabb-only'

/** Least-overlap axis and depth candidate from the two world AABBs. */
export interface SceneInspectionPenetration {
  axis: 'x' | 'y' | 'z'
  depth: number
}

/** One unique part pair whose world AABBs overlap. */
export interface SceneInspectionIntersection {
  /** Deterministic `partA::partB` key using document part order. */
  pairId: string
  /** The two part ids in document order. */
  partIds: [string, string]
  status: SceneInspectionIntersectionStatus
  /** Always true for a returned row; kept explicit for callers. */
  aabbOverlap: boolean
  /** Count of triangle pairs confirmed to intersect. */
  triangleIntersections: number
  /** One world-space point inside a confirmed triangle intersection. */
  point: Vec3 | null
  /** Least-penetration AABB axis and depth candidate. */
  penetration: SceneInspectionPenetration | null
}

/** Result of a shared-rig inspection query. `rig` is null when undeclared. */
export interface SharedRigInspectionResult {
  savedPoses?: { id: string; name: string; bindingCount: number }[]
  savedPoseCount?: number
  kind: 'shared-rig'
  revision: ProjectRevision
  rig: SceneInspectionSharedRig | null
  items: SceneInspectionSharedRigControl[]
  nextCursor: SceneInspectionCursor | null
}

/** Result of an intersections inspection query. */
export interface IntersectionsInspectionResult {
  kind: 'intersections'
  revision: ProjectRevision
  items: SceneInspectionIntersection[]
  nextCursor: SceneInspectionCursor | null
}

/** Confirmed geometric relationship of one candidate part pair. */
export type ContactRelation = 'contact' | 'near-gap' | 'clearance'

/** One bounded candidate pair and its measured surface separation. */
export interface ContactGraphPairRow {
  /** Deterministic `partA::partB` key using scoped document order. */
  pairId: string
  /** The two scoped part ids in document order. */
  partIds: [string, string]
  relation: ContactRelation
  /** True when the raw world AABBs overlap; false when only the near-gap expansion did. */
  boundsOverlap: boolean
  /** Minimum world surface gap; 0 when the meshes touch or intersect. */
  gap: number
  /** World-space midpoint of the closest surface features, or null if unknown. */
  contactPoint: Vec3 | null
  /** Scoped parts of this pair hidden in the host session view state. */
  hiddenPartIds: string[]
  /** False when the triangle budget stopped this pair's narrow phase early. */
  complete: boolean
}

/** One bounded connected component over confirmed contact edges. */
export interface ContactGraphComponentRow {
  /** First scoped part id in document order, used as the stable component key. */
  componentId: string
  /** Bounded member part ids in document order. */
  partIds: string[]
  /** Exact member count before the id cap. */
  partCount: number
  /** Confirmed contact pairs fully inside this component. */
  contactPairCount: number
  /** True when any member is an anchor, or an anchor-connected member. */
  anchored: boolean
  /** True when `partIds` is shorter than `partCount`. */
  partIdsTruncated: boolean
}

/** Exact measured geometry and search counts for one contact-graph page. */
export interface ContactGraphMeasurements {
  /** Always true: these counts are measured, not estimated. */
  measured: true
  scopedPartCount: number
  hiddenPartCount: number
  polygonCount: number
  triangleCount: number
  vertexCount: number
  /** Candidate pairs actually classified (bounded by the pair budget). */
  candidatePairCount: number
  contactPairCount: number
  nearGapPairCount: number
  clearancePairCount: number
  /** Scoped parts with no confirmed contact edge. */
  isolatedPartCount: number
  componentCount: number
  anchoredPartCount: number
  unanchoredPartCount: number
}

/** Explicitly labeled cost estimate, never presented as a measured call. */
export interface ContactSubmissionEstimate {
  label: 'estimated-submission'
  /** Always false: derived from geometry counts, not measured submission work. */
  measured: false
  basis: 'geometry-counts'
  partCount: number
  faceCount: number
  triangleCount: number
  vertexCount: number
}

/** Search-budget accounting for a contact-graph query. */
export interface ContactGraphSearch {
  pairChecksPerformed: number
  triangleChecksPerformed: number
  pairCheckBudget: number
  triangleCheckBudget: number
  truncated: boolean
  incompleteReason: 'pair-budget' | 'triangle-budget' | null
}

/** Anchor assumptions and unreachable-part evidence. */
export interface ContactGraphAnchors {
  provided: boolean
  /** Echoed anchor part ids in request order. */
  anchorIds: string[]
  anchoredPartCount: number
  unanchoredPartCount: number
  /** Distinct components containing at least one unanchored part. */
  unanchoredComponentCount: number
  /** Bounded unanchored part ids in stable order. */
  unanchoredPartIds: string[]
  unanchoredPartIdsTruncated: boolean
}

/** One assembly (group) ranked by geometry cost and contact structure. */
export interface ContactAssemblyRow {
  groupId: string
  name: string
  parentGroupId: string | null
  partCount: number
  hiddenPartCount: number
  polygonCount: number
  triangleCount: number
  vertexCount: number
  /** Confirmed contact pairs with both parts inside this assembly. */
  contactPairCount: number
  /** Distinct contact components touching this assembly's parts. */
  componentCount: number
  /** Assembly parts with no confirmed contact edge. */
  isolatedPartCount: number
  /** True when every assembly part is anchor-reachable; false without anchors. */
  anchored: boolean
  /** Labeled geometry-derived submission estimate for this assembly. */
  estimate: ContactSubmissionEstimate
}

/** Result of a contact-graph inspection query. */
export interface ContactGraphInspectionResult {
  kind: 'contact-graph'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  pose: {
    clipId: string | null
    frame: number | null
  }
  tolerance: number
  nearGap: number
  anchors: ContactGraphAnchors
  /** Measured counts for this page's scoped document. */
  measurements: ContactGraphMeasurements
  /** Labeled geometry-derived estimate for the whole scope, separate from measurements. */
  estimate: ContactSubmissionEstimate
  search: ContactGraphSearch
  /** Bounded pair page in scoped document order. */
  pairs: ContactGraphPairRow[]
  /** Ranked assembly page (triangle count descending, then document order). */
  assemblies: ContactAssemblyRow[]
  /** Bounded component rows on every page. */
  components: ContactGraphComponentRow[]
  totalComponentCount: number
  componentsTruncated: boolean
  /** Bounded actionable ids for parts with no confirmed contact edge. */
  isolatedPartIds: string[]
  isolatedPartIdsTruncated: boolean
  /** Bounded actionable ids for hidden scoped parts. */
  hiddenPartIds: string[]
  hiddenPartIdsTruncated: boolean
  nextCursor: SceneInspectionCursor | null
}

/** One axis extreme value and the first sampled frame that attained it. */
export interface MotionAxisExtreme {
  value: number
  frame: number
}

/** Per-axis min/max extremes in the requested reference frame. */
export interface MotionAxisExtrema {
  min: MotionAxisExtreme
  max: MotionAxisExtreme
}

/** Axis min/max extrema for one target across evaluated frames. */
export interface MotionTargetExtrema {
  x: MotionAxisExtrema
  y: MotionAxisExtrema
  z: MotionAxisExtrema
}

/**
 * First/last sampled closure for one target. Bounds and positions are in the
 * requested reference frame; delta distances (`positionDeltaM`,
 * `maxCornerDeltaM`) are world metres at the last sampled reference pose.
 */
export interface MotionEndpointClosure {
  firstFrame: number | null
  lastFrame: number | null
  firstPosition: Vec3 | null
  lastPosition: Vec3 | null
  positionDelta: Vec3 | null
  positionDeltaM: number | null
  firstBounds: SpatialBoundsBox | null
  lastBounds: SpatialBoundsBox | null
  boundsMinDelta: Vec3 | null
  boundsMaxDelta: Vec3 | null
  maxCornerDeltaM: number | null
}

/** One measured motion-analysis target row. */
export interface MotionTargetRow {
  targetId: string
  nodeKind: 'part' | 'group'
  name: string
  /** Transformed mesh vertex count per pose (group targets sum descendant parts). */
  vertexCount: number
  measuredFrameCount: number
  unmeasuredFrameCount: number
  /** Vertex transforms performed for this target across evaluated frames. */
  vertexSamples: number
  /** Union of sampled bounds in the requested reference frame; null when no vertices/frames. */
  bounds: SpatialBoundsBox | null
  /** Per-axis extrema with first attaining frame; null when no bounds were measured. */
  extrema: MotionTargetExtrema | null
  endpointClosure: MotionEndpointClosure
  /** Maximum world-metre displacement of the relative target pivot from the first pose; null with no frames. */
  travelM: number | null
  /** True only when every requested frame was evaluated for this target. */
  measured: boolean
}

/** Why a motion-analysis result is partial. */
export interface MotionAnalysisTruncation {
  reason:
    | 'pose-budget'
    | 'vertex-budget'
    | 'work-budget'
    | 'result-budget'
    | 'no-surface'
    | 'cancelled'
  /** Applicable cap value, omitted for cancellation/no-surface. */
  budget?: number
}

/** Bounded description of requested frames that were not evaluated. */
export interface MotionAnalysisUnmeasuredFrames {
  firstFrame: number
  lastFrame: number
  count: number
}

/** First sampled frame with a surface intersection and its world point. */
export interface MotionPairIntersectionFinding {
  frame: number
  point: Vec3
}

/** Frame and world gap for an intended designed-contact or clearance finding. */
export interface MotionPairGapFinding {
  frame: number
  gapM: number
}

/**
 * AABB overlap least-penetration axis candidate. This is the same candidate
 * reported by intersections inspection; it is not a mesh-volume penetration
 * proof and never detects one mesh entirely containing another.
 */
export interface MotionPairPenetrationCandidate {
  frame: number
  axis: 'x' | 'y' | 'z'
  depth: number
  basis: 'aabb-overlap-candidate'
}

/** Separated findings for the pair's minimum-gap sampled frame. */
export interface MotionPairWorstFrameFindings {
  frame: number
  gapM: number
  surfaceIntersection: boolean
  boundsOverlap: boolean
  penetration: MotionPairPenetrationCandidate | null
  designedContact: boolean
  clearanceViolation: boolean
}

/** Caveat attached when AABB overlap lacks a surface intersection. */
export type MotionContainmentCaveat =
  'aabb-overlap-without-surface-intersection-does-not-exclude-containment'

/** One explicit moving-pair clearance result across sampled frames. */
export interface MotionPairRow {
  pairId: string
  partIds: [string, string]
  /** Resolved designed-contact tolerance in world metres. */
  toleranceM: number
  /** Resolved required clearance in world metres. */
  clearanceM: number
  /** True only when every requested frame was evaluated with a measured surface gap. */
  measured: boolean
  measuredFrameCount: number
  unmeasuredFrameCount: number
  /** Frames skipped by conservative bounds because exact work could not change findings. */
  prunedFrameCount: number
  /** Minimum exact sampled surface gap in world metres; null when no surface was measured. */
  minGapM: number | null
  /** Earliest frame attaining minGapM; null when no surface was measured. */
  worstFrame: number | null
  worstFrameFindings: MotionPairWorstFrameFindings | null
  /** First sampled frame with an exact triangle surface intersection. */
  surfaceIntersection: MotionPairIntersectionFinding | null
  /** Minimum-gap intended contact frame, or null when no frame is within tolerance. */
  designedContact: MotionPairGapFinding | null
  /** Minimum-gap clearance violation frame, or null when none violates required clearance. */
  clearanceViolation: MotionPairGapFinding | null
  /** First sampled AABB-overlap penetration candidate (not a volume proof). */
  penetration: MotionPairPenetrationCandidate | null
  /** True when any evaluated frame had overlapping AABBs. */
  boundsOverlap: boolean
  containmentCaveat: MotionContainmentCaveat | null
}

/** Measured and budgeted work counts for one motion-analysis request. */
export interface MotionAnalysisWork {
  poseBudget: number
  posesRequested: number
  posesEvaluated: number
  vertexSampleBudget: number
  vertexSamples: number
  resultByteBudget: number
  /** Serialized UTF-8 bytes of returned target and pair rows, bounded by resultByteBudget. */
  resultRowBytes: number
  /** Maximum explicit pair count (independent from targetCount). */
  pairBudget: number
  pairCount: number
  surfaceCheckBudget: number
  /** Triangle-pair checks performed across all pairs and evaluated frames. */
  surfaceChecks: number
  /** Pair-frame measurements that ran the exact distance/intersection kernel. */
  pairFramesEvaluated: number
  /** Pair-frames skipped by conservative AABB/bounds pruning. */
  pairFramesPruned: number
  targetCount: number
  /** Distinct node world-matrix evaluations (targets, pairs, descendants and reference). */
  transformEvaluations: number
}

/** Result of a motion-analysis inspection query (4m0.2/4m0.3). */
export interface MotionAnalysisInspectionResult {
  automatic?: import('../editor/automaticMotionReview').AutomaticMotionReview
  kind: 'motion-analysis'
  revision: ProjectRevision
  clipId: string
  relativeTo: string | null
  frameRange: MotionFrameRange
  boundsFrame: {
    relativeTo: string | null
    space: 'reference' | 'world'
  }
  units: {
    bounds: 'reference-frame-coordinates'
    distances: 'world-metres'
  }
  /** Explicit finite-sampling and containment limits of this evidence. */
  sampling: {
    integerFramesOnly: true
    betweenSamplesMeasured: false
    volumeContainmentMeasured: false
  }
  status: 'complete' | 'partial'
  measured: boolean
  requestedFrameCount: number
  evaluatedFrameCount: number
  /** Evaluated integer frames in sampling order (at most MAX_MOTION_ANALYSIS_POSES). */
  evaluatedFrames: number[]
  unmeasuredFrames: MotionAnalysisUnmeasuredFrames | null
  truncation: MotionAnalysisTruncation | null
  targets: MotionTargetRow[]
  targetCount: number
  returnedTargetCount: number
  unmeasuredTargetIds: string[]
  pairs: MotionPairRow[]
  pairCount: number
  returnedPairCount: number
  unmeasuredPairIds: string[]
  work: MotionAnalysisWork
}

/** One ranked surface color row: deterministic count-first, color-tie-break. */
export interface SurfaceAnalysisColorRow {
  /** sRGB RGBA bytes: stored face baseColor (baseColors) or resolved solid color (solidColors). */
  color: Rgba
  /** Scoped face count carrying this color. */
  faceCount: number
  /** Measured world-space area of those faces in square meters (0 for unmeasured/degenerate). */
  area: number
  /** Distinct scoped parts carrying at least one face with this color. */
  partCount: number
}

/** Bounded deterministic top-color ranking with exact omitted totals. */
export interface SurfaceAnalysisColorRanking {
  /** Exact number of distinct RGBA values in scope. */
  distinctCount: number
  /** Number of rows in `top` (at most MAX_SURFACE_ANALYSIS_TOP_ROWS). */
  returnedCount: number
  /** Exact number of distinct values omitted from `top`. */
  omittedCount: number
  /** Exact scoped face count across omitted values. */
  omittedFaceCount: number
  /** Rows ranked by faceCount descending, then RGBA ascending; capped at 32. */
  top: SurfaceAnalysisColorRow[]
}

/** One ranked named-material binding row. */
export interface SurfaceAnalysisMaterialBindingRow {
  materialId: string
  /** Resolved material display name, or null for a dangling assignment. */
  name: string | null
  /** True when the stored material record exists (dangling bindings are false). */
  resolved: boolean
  /** All scoped faces carrying this assignment (mapped or solid). */
  faceCount: number
  /** Bound faces stored solid (textureId null) whose visible color the material overrides. */
  solidFaceCount: number
  /** Bound faces mapped to a resolvable texture. */
  mappedFaceCount: number
  /** Distinct scoped parts carrying at least one bound face. */
  partCount: number
  /** Resolved material sRGB RGBA color, or null for a dangling binding. */
  color: Rgba | null
}

/** Named material bindings separated from stored base colors and appearance flags. */
export interface SurfaceAnalysisMaterialBindings {
  /** Faces carrying a non-null materialId (resolved or dangling). */
  assignedFaceCount: number
  /** Faces with no materialId. */
  unassignedFaceCount: number
  /** Faces whose materialId does not resolve to a stored material record. */
  danglingBindingFaceCount: number
  /** Exact distinct materialId values in scope (including dangling). */
  distinctBindingCount: number
  returnedCount: number
  omittedCount: number
  /** Exact scoped face count across omitted bindings. */
  omittedFaceCount: number
  /** Rows ranked by faceCount descending, then materialId ascending; capped at 32. */
  top: SurfaceAnalysisMaterialBindingRow[]
}

/**
 * Resolved per-face appearance flags over the scoped faces. Boolean flags use
 * the shared document resolvers (material record wins over face flag, legacy
 * fallbacks apply); mapped texture alpha is never read from pixels.
 */
export interface SurfaceAnalysisAppearanceFlags {
  unlitFaceCount: number
  /** Non-black resolved emissive triple (strength not evaluated). */
  emissiveFaceCount: number
  /**
   * Faces with resolved alphaMode MASK/BLEND, or unspecified legacy alpha
   * where the resolved solid/base color alpha is below 255. Explicit OPAQUE
   * is opaque regardless of stored alpha.
   */
  transparentFaceCount: number
  /** Effective two-sided faces: material doubleSided when explicit, else face/legacy rule. */
  twoSidedFaceCount: number
  alphaModeFaceCounts: {
    unspecified: number
    opaque: number
    mask: number
    blend: number
  }
}

export interface SurfaceAnalysisNormalLayer {
  kind: 'png' | 'height'
  /** Stored enabled flag (before strength evaluation). */
  enabled: boolean
  strength: number
  width: number
  height: number
  /** True only when enabled and strength > 0 (effective normal coverage). */
  effective: boolean
}

/** Exact counts and byte ranges over one decoded sheet (no raw texels). */
export interface SurfaceAnalysisTexelStats {
  texelCount: number
  channelCount: number
  channelMin: number[]
  channelMax: number[]
  /// Per-channel arithmetic mean of stored byte values, rounded to 1e-6.
  channelMean: number[]
  /** Texels with at least one nonzero channel. */
  nonzeroTexelCount: number
  /** Alpha == 255 texel count for 4-channel data; null otherwise. */
  fullAlphaTexelCount: number | null
  /** Alpha == 0 texel count for 4-channel data; null otherwise. */
  transparentAlphaTexelCount: number | null
}

/** Decoded color fingerprint (canonical dimensions + RGBA bytes). */
export interface SurfaceAnalysisColorEvidence {
  /** Lowercase hex SHA-256 over canonical dimensions and decoded RGBA bytes. */
  digest: string
  width: number
  height: number
  texels: SurfaceAnalysisTexelStats
}

/** Stored normal-layer enablement and decoded fingerprint; no raw payload. */
export interface SurfaceAnalysisNormalEvidence {
  /** True when the texture stores a normal/height layer. */
  stored: boolean
  kind: 'png' | 'height' | null
  /** Stored enabled flag (before strength evaluation). */
  enabled: boolean
  /** True only when stored, enabled and strength > 0. */
  effective: boolean
  /** Lowercase hex SHA-256 over canonical dimensions and decoded normal bytes; null when unmeasured/absent. */
  digest: string | null
  width: number | null
  height: number | null
  texels: SurfaceAnalysisTexelStats | null
}

/** One row's opt-in sheet evidence; digests/statistics cover stored full-sheet data. */
export interface SurfaceAnalysisSheetEvidence {
  status: 'measured' | 'unmeasured'
  reason:
    | null
    | 'decode-budget'
    | 'cancelled'
    | 'result-budget'
    | 'normal-decode-failed'
    | 'invalid-color-bytes'
  /** True when both color and normal evidence were served from the content cache. */
  cached: boolean
  color: SurfaceAnalysisColorEvidence | null
  normal: SurfaceAnalysisNormalEvidence
}

/** Bounded work/caps summary for one opt-in sheet-evidence page. */
export interface SurfaceAnalysisSheetEvidenceSummary {
  status: 'complete' | 'partial'
  partial: boolean
  reason:
    | null
    | 'decode-budget'
    | 'decode-failed'
    | 'result-budget'
    | 'cancelled'
  caps: {
    decodedBytes: number
    pageBytes: number
    pageRows: number
  }
  work: {
    /** Decoded color + normal bytes measured during this request (cache misses). */
    decodedBytes: number
    colorBytes: number
    normalBytes: number
    /** Rows where at least one component required a new decode. */
    decodedSheetCount: number
    /** Rows fully satisfied from the immutable-content cache. */
    cachedSheetCount: number
    /** Page rows whose evidence could not be measured (budget/cancel/error). */
    unmeasuredSheetCount: number
    /** Current bounded cache component entry count after this request. */
    cacheEntries: number
  }
}

/** One unique referenced sheet row (deduplicated by texture id). */
export interface SurfaceAnalysisSheetRow {
  textureId: string
  ownerPartId: string
  width: number
  height: number
  kind: SceneInspectionTextureKind
  /** Scoped faces referencing this texture id (mapped or not). */
  faceCount: number
  mappedFaceCount: number
  /** World-space area of mapped scoped faces in square meters. */
  mappedArea: number
  normalMappedFaceCount: number
  /** World-space area of mapped faces with an enabled normal layer. */
  normalMappedArea: number
  /** Stored normal-layer metadata without bytes/PNG payloads; null when absent. */
  normalMap: SurfaceAnalysisNormalLayer | null
  /** Present only when the query sets includeSheetEvidence:true. */
  evidence?: SurfaceAnalysisSheetEvidence
}

/** World-space coverage totals and mapped-area denominators. */
export interface SurfaceAnalysisCoverage {
  unit: 'square-meters'
  /** Total measured world area in square meters (the area-fraction denominator). */
  measuredArea: number
  faceCount: number
  /** Faces with all vertices resolved and at least three corners. */
  measuredFaceCount: number
  /** Faces with missing vertex references or fewer than three corners (area excluded). */
  unmeasuredFaceCount: number
  /** Measured faces whose world area is not positive. */
  degenerateFaceCount: number
  unmeasuredReason: string | null
  mapped: {
    faceCount: number
    paintableFaceCount: number
    area: number
    /** area / denominator when denominator > 0, else null. */
    fraction: number | null
    /** Measured world area in square meters used as the fraction denominator. */
    denominator: number
  }
  normalMapped: {
    faceCount: number
    area: number
    fraction: number | null
    denominator: number
  }
  /** All non-mapped faces split by stored texture state; area sums measured area. */
  unmapped: {
    faceCount: number
    area: number
    solidFaceCount: number
    solidArea: number
    missingTextureFaceCount: number
    missingTextureArea: number
    unmappedPaintableFaceCount: number
    unmappedPaintableArea: number
  }
}

/** Result of a surface-analysis inspection query (4m0.4, extended by 4m0.5). */
export interface SurfaceAnalysisInspectionResult {
  kind: 'surface-analysis'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  units: {
    area: 'square-meters'
    color: 'sRGB-bytes'
  }
  partCount: number
  faceCount: number
  /** Exact unique referenced sheet count in scope on every page. */
  sheetCount: number
  /** Stored face.baseColor ranking over every scoped face. */
  baseColors: SurfaceAnalysisColorRanking
  /** Visible solid-color ranking over stored-solid faces after material override. */
  solidColors: SurfaceAnalysisColorRanking
  materials: SurfaceAnalysisMaterialBindings
  appearance: SurfaceAnalysisAppearanceFlags
  coverage: SurfaceAnalysisCoverage
  /** One page of unique referenced sheet rows sorted by textureId ascending. */
  sheets: SurfaceAnalysisSheetRow[]
  /** Present only when the query sets includeSheetEvidence:true. */
  sheetEvidence?: SurfaceAnalysisSheetEvidenceSummary
  nextCursor: SceneInspectionCursor | null
}

export interface SolidPaletteInspectionResult {
  kind: 'solid-palette'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  examinedFaceCount: number
  protectedFaceCount: number
  exclusions: { mapped: number; materialBound: number; alpha: number }
  partTotals: Array<{ partId: string; eligible: number; protected: number }>
  colors: Array<{ color: Rgba; eligibleFaceCount: number; partIds: string[]; omittedPartCount?: number }>
  nextCursor: SceneInspectionCursor | null
}

/**
 * One candidate-color mapping row in a consolidation proposal. `color` is the
 * original eligible sRGB RGBA; `target` is the chosen original representative.
 * `channelDelta` is the inclusive max per-channel sRGB byte shift (0 when the
 * row is its own representative). Rows are ranked by original face count
 * descending then RGBA ascending; at most
 * {@link MAX_COLOR_CONSOLIDATION_MAPPING_ROWS} are returned.
 */
export interface ColorConsolidationMappingRow {
  color: Rgba
  target: Rgba
  /** Eligible faces originally carrying `color`. */
  faceCount: number
  /** Those faces whose visible solid color changes to `target`. */
  changedFaceCount: number
  /** Per-face maximum of |R|, |G|, |B| differences between `color` and `target`. */
  channelDelta: number
  /** True when `color` itself was selected as a representative. */
  representative: boolean
}

/** Mutually exclusive protected-face exclusion counts (precedence documented on the result). */
export interface ColorConsolidationExclusionReasons {
  locked: number
  mapped: number
  materialBound: number
  emissive: number
  transparent: number
  alphaMode: number
}

/** Protected faces excluded from consolidation, with exact reason counts. */
export interface ColorConsolidationExclusions {
  /** Unique excluded scoped faces (equals the sum of `reasons`). */
  faceCount: number
  reasons: ColorConsolidationExclusionReasons
}

/** One model-only export budget snapshot (the published export-budget fields). */
export interface ColorConsolidationModelCostSnapshot {
  meshes: number
  primitives: number
  triangles: number
  materials: number
  textures: number
  textureBytes: number
}

/** Prospective cost of a ready proposal, measured from the real planner. */
export interface ColorConsolidationProspective {
  commandCount: number
  /** Reused edit-batch preflight cost accounting for the generated batch. */
  preflight: {
    before: EditBatchPreflightCounts
    planned: EditBatchPreflightCounts
    expansion: EditBatchPreflightExpansion
    modifierWork: number
    affected: EditBatchPreflightAffectedCounts
  }
  /** Model-only export counts before and after the planned recolor batch. */
  modelCost: {
    before: ColorConsolidationModelCostSnapshot
    after: ColorConsolidationModelCostSnapshot
  }
}

/** Ready-to-apply atomic batch bound to its proposal digest. */
export interface ColorConsolidationBatch {
  dslVersion: EditDslVersion
  baseRevision: ProjectRevision
  /** SHA-256 over session generation, baseRevision and exact commands. */
  previewDigest: string
  /** Ordered `recolor-faces` commands (one per representative with changes). */
  commands: RecolorFacesCommand[]
}

/** Result of a color-consolidation-proposal query (4m0.11). Read-only. */
export interface ColorConsolidationProposalResult {
  kind: 'color-consolidation-proposal'
  revision: ProjectRevision
  scope: ScopedInspectionScope
  units: {
    color: 'sRGB-bytes'
    distance: 'max-sRGB-channel-delta'
  }
  maxChannelDelta: number
  /** `ready` has a batch; `noop` changes nothing; `blocked` has blockers. */
  status: 'ready' | 'noop' | 'blocked'
  partCount: number
  /** All scoped faces before eligibility filtering. */
  faceCount: number
  /** Eligible opaque, unmapped, unbound, non-emissive solid faces. */
  candidateFaceCount: number
  /** Distinct eligible solid RGBA values. */
  candidateColorCount: number
  /** Eligible faces whose color changes to a different representative. */
  changedFaceCount: number
  /** Distinct eligible colors assigned to a different representative. */
  changedColorCount: number
  changedPartCount: number
  /** Changed part ids in document order, bounded by MAX_COLOR_CONSOLIDATION_PART_IDS. */
  changedPartIds: string[]
  changedPartIdsTruncated: boolean
  /**
   * Protected exclusions with mutually exclusive precedence: locked, mapped,
   * materialBound, emissive, transparent (stored alpha < 255), alphaMode
   * (explicit/resolved alpha mode). Counts sum to `faceCount`.
   */
  excludedFaceCount: number
  exclusions: ColorConsolidationExclusions
  /** Ranked mapping rows, at most MAX_COLOR_CONSOLIDATION_MAPPING_ROWS. */
  mappings: ColorConsolidationMappingRow[]
  mappingCount: number
  returnedMappingCount: number
  omittedMappingCount: number
  /** Eligible faces across mappings omitted from `mappings`. */
  omittedMappingFaceCount: number
  /** Maximum channel shift across changed faces (0 when no change). */
  maxColorShift: number
  /** Ready batch digest, or null for noop/blocked. */
  proposalDigest: string | null
  /** Apply-ready batch, or null for noop/blocked. */
  batch: ColorConsolidationBatch | null
  /** Real planner/preflight and model-budget cost for a ready batch; else null. */
  prospective: ColorConsolidationProspective | null
  /** Blocking edit-DSL issues for blocked plans; empty otherwise. */
  blockers: EditDslIssue[]
}

/** One vertex row: stable vertex id and part-local position, in mesh order. */
export interface SceneInspectionVertex {
  vertexId: string
  position: Vec3
}

/**
 * One canonical edge row from the shared mesh adjacency: the endpoint id
 * pair sorted lexicographically, every incident face id in occurrence
 * order, and the current part-local length between the endpoints.
 */
export interface SceneInspectionTopologyEdge {
  vertexIds: [string, string]
  faceIds: string[]
  length: number
}

/**
 * One face row: stable face id and its ordered vertex loop in mesh order,
 * the authored smooth-shading and two-sided flags (false when the face
 * omits them), and the effective sidedness under the part-level rule.
 */
export interface SceneInspectionTopologyFace {
  faceId: string
  vertexIds: string[]
  smoothShading: boolean
  twoSided: boolean
  effectivelyTwoSided: boolean
}

/** Result of a part-topology vertices query. */
export interface PartTopologyVerticesInspectionResult {
  kind: 'part-topology'
  revision: ProjectRevision
  partId: string
  element: 'vertices'
  items: SceneInspectionVertex[]
  nextCursor: SceneInspectionCursor | null
}

/** Result of a part-topology edges query. */
export interface PartTopologyEdgesInspectionResult {
  kind: 'part-topology'
  revision: ProjectRevision
  partId: string
  element: 'edges'
  items: SceneInspectionTopologyEdge[]
  nextCursor: SceneInspectionCursor | null
}

/** Result of a part-topology faces query. */
export interface PartTopologyFacesInspectionResult {
  kind: 'part-topology'
  revision: ProjectRevision
  partId: string
  element: 'faces'
  items: SceneInspectionTopologyFace[]
  nextCursor: SceneInspectionCursor | null
}

/** Result of a part-topology inspection query, discriminated by `element`. */
export type PartTopologyInspectionResult =
  | PartTopologyVerticesInspectionResult
  | PartTopologyEdgesInspectionResult
  | PartTopologyFacesInspectionResult

/**
 * Result of an export-budget query: decoded-GLB-equal counts for the
 * committed model-only export. `primitives` is a surface/cost proxy,
 * not a measured draw-call count.
 */
export interface ExportBudgetInspectionResult {
  kind: 'export-budget'
  revision: ProjectRevision
  mode: 'model-only'
  meshes: number
  primitives: number
  triangles: number
  materials: number
  textures: number
  textureBytes: number
}

/** One named-material row with effective appearance flags and usage counts (M5). */
export interface MaterialInspectionRow {
  id: string
  name: string
  color: Rgba
  unlit: boolean
  emissive: [number, number, number] | null
  /** Effective emission strength (M05): stored value, else implicit 1. */
  emissiveStrength: number
  mapTint: [number, number, number] | null
  alphaMode: AlphaMode | null
  /** Effective cutoff: MASK ? (stored ?? 0.5) : (stored ?? null). */
  alphaCutoff: number | null
  /** Effective metallic factor (M02): stored value, else matte default 0. */
  metallic: number
  /** Effective roughness factor (M02): stored value, else matte default 1. */
  roughness: number
  /** Stored sidedness (M12): explicit true/false, else null (unspecified). */
  doubleSided: boolean | null
  faceCount: number
  partCount: number
}

/** Result of a materials query: one sorted page of material rows. */
export interface MaterialsInspectionResult {
  kind: 'materials'
  revision: ProjectRevision
  items: MaterialInspectionRow[]
  nextCursor: SceneInspectionCursor | null
}

/** Result of a node-metadata query: one node's cloned extras (or null). */
export interface NodeMetadataInspectionResult {
  kind: 'node-metadata'
  revision: ProjectRevision
  nodeId: string
  nodeKind: 'part' | 'group'
  name: string
  extras: JsonRecord | null
}

/** World `T * R * S` decomposition of a spatial result's world matrix. */
export interface SpatialWorldTrs {
  /** Image of the local origin under the world matrix (no pivot term). */
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

/** Normalized signed world basis columns; null per degenerate column. */
export interface SpatialInspectionBasis {
  x: Vec3 | null
  y: Vec3 | null
  z: Vec3 | null
}

/** Axis-aligned bounds box in one measurement frame (N05). */
export interface SpatialBoundsBox {
  min: Vec3
  max: Vec3
  size: Vec3
}

/** Oriented bounds in the node's world basis frame (N05). */
export interface SpatialOrientedBounds {
  center: Vec3
  axes: { x: Vec3; y: Vec3; z: Vec3 }
  halfExtents: Vec3
}

/**
 * Measured bounds over transformed mesh vertices (N05). `local` is the
 * mesh frame for a part, or the queried group's local frame with
 * descendants; `world` is the axis-aligned world box. `oriented` is null
 * under shear/degeneracy (see `orientedDiagnostic`) while the
 * axis-aligned boxes are still returned.
 */
export interface SpatialNodeBounds {
  local: SpatialBoundsBox
  world: SpatialBoundsBox
  oriented: SpatialOrientedBounds | null
  orientedDiagnostic: string | null
  vertexCount: number
}

/**
 * Result of a spatial query (N04): one node's local TRS+pivot, column-major
 * parent and world matrices composed via sceneMath
 * (`T(position) * R * S * T(-pivot)` per node along the ancestor chain),
 * the world pivot, normalized basis columns, and the world TRS
 * decomposition. When the world matrix shears or degenerates, `worldTrs`
 * is null and `worldTrsDiagnostic` says why — no rotation is fabricated.
 */
/** One node's spatial row (shared by single-node and rows results, N06). */
export interface SpatialNodeRow {
  nodeId: string
  nodeKind: 'part' | 'group'
  name: string
  parentGroupId: string | null
  /** Authored local transform, cloned verbatim (rest pose). */
  local: {
    position: Vec3
    rotation: Quaternion
    scale: Vec3
    pivot: Vec3
  }
  /** Column-major 16-number parent-chain world matrix (identity at root). */
  parentMatrix: number[]
  /** Column-major 16-number world matrix including the node's local matrix. */
  worldMatrix: number[]
  /** World-space image of the node's pivot point. */
  worldPivot: Vec3
  /** Normalized signed columns of the world linear part, if non-degenerate. */
  basis: SpatialInspectionBasis
  /** Determinant of the world matrix. */
  determinant: number
  /** Verified world TRS decomposition, or null when nonrepresentable. */
  worldTrs: SpatialWorldTrs | null
  /** Why `worldTrs` is null (shear/degenerate/nonrepresentable), else null. */
  worldTrsDiagnostic: string | null
  /** Bounds over transformed vertices (N05); null when the measured node set has no vertices. */
  bounds: SpatialNodeBounds | null
}

/** Normalized top-left screen rectangle (V01). */
export interface ScreenLayoutRect {
  x: number
  y: number
  width: number
  height: number
}

/** One measured node in a screen-layout result (V01). */
export interface ScreenLayoutRow {
  nodeId: string
  nodeKind: 'part' | 'group'
  /** Normalized clipped rectangle, or null when nothing survives the frustum (behind camera / empty). */
  rect: ScreenLayoutRect | null
  /** True when any vertex lay outside the frustum (partially clipped or fully behind). */
  clipped: boolean
}

/** Result of a screen-layout query (V01). */
export interface ScreenLayoutInspectionResult {
  kind: 'screen-layout'
  revision: ProjectRevision
  sampleSize: { width: number; height: number }
  clipId: string | null
  frame: number | null
  items: ScreenLayoutRow[]
}

/** One comparison-sheet cell in a shot-plan result (FL8.16). */
export interface ShotPlanCell {
  index: number
  column: number
  row: number
  x: number
  y: number
  width: number
  height: number
  view?: 'front' | 'back' | 'left' | 'right' | 'three-quarter' | 'top'
  cameraId?: string
  clipId?: string
  frame: number | null
  animated: boolean
  source: unknown
  framing: unknown
  camera?: unknown
  fixedCamera?: unknown
  renderHeadingDegrees: number
  rasterProjection: string
  viewMatrix: number[]
  projectionMatrix: number[]
}

/** Result of a shot-plan query (FL8.16). */
export interface ShotPlanInspectionResult {
  clearance?: import('../export/shotClearance').ShotClearanceReport
  kind: 'shot-plan'
  revision: ProjectRevision
  clipId: string
  gate: { width: number; height: number }
  sheet: { width: number; height: number; columns: number; rows: number }
  sourceFrames: Array<number | null>
  timing: unknown
  coverage: unknown
  settings: unknown
  cells: ShotPlanCell[]
}

/** Single-node spatial result: the node row plus its sampled clip/frame echo (N06). */
export interface SpatialInspectionResult extends SpatialNodeRow {
  kind: 'spatial'
  revision: ProjectRevision
  /** Sampled clip id, or null for the rest pose. */
  clipId: string | null
  /** Sampled frame, or null for the rest pose. */
  frame: number | null
}

/** Group-scope spatial rows page (N06): one page of node rows at a sampled pose. */
export interface SpatialRowsInspectionResult {
  kind: 'spatial'
  revision: ProjectRevision
  scope: {
    groupId: string
    includeDescendants: boolean
  }
  /** Sampled clip id, or null for the rest pose. */
  clipId: string | null
  /** Sampled frame, or null for the rest pose. */
  frame: number | null
  items: SpatialNodeRow[]
  nextCursor: SpatialPageCursor | null
}

/** Result of any inspection query. */
export type SceneInspectionQueryResult =
  | SummaryInspectionResult
  | GroupsInspectionResult
  | ReliefPagesInspectionResult
  | PartsInspectionResult
  | FacesInspectionResult
  | GeometryInspectionResult
  | ExportBudgetInspectionResult
  | ViewportStatsInspectionResult
  | NodeMetadataInspectionResult
  | SpatialInspectionResult
  | SpatialRowsInspectionResult
  | MotionAnalysisInspectionResult
  | SurfaceAnalysisInspectionResult
  | SolidPaletteInspectionResult
  | ColorConsolidationProposalResult
  | MaterialsInspectionResult
  | InstancesInspectionResult
  | { kind: 'simplify-job'; revision: number; jobId: string; state?: string; items?: SimplifyPreviewRow[]; nextOffset?: number | null }
  | SimplifyPreviewResult
  | PackPreviewResult
  | DeleteGroupPreviewResult
  | SocketFitPreviewResult
  | BulkEditPreviewResult
  | EditBatchPreflightResult
  | WeldPreviewResult
  | PrimitiveSegmentsPreviewResult
  | ChangesInspectionResult
  | ClipsInspectionResult
  | ClipTrackSummaryResult
  | CamerasInspectionResult
  | CameraKeysInspectionResult
  | LightingInspectionResult
  | KeysInspectionResult
  | FacePaintInspectionResult
  | SheetLayoutInspectionResult
  | UvLayoutInspectionResult
  | AssetCheckInspectionResult
  | SkinAuthoringInspectionResult
  | IntersectionsInspectionResult
  | ContactGraphInspectionResult
  | SharedRigInspectionResult
  | PartTopologyInspectionResult
  | ScreenLayoutInspectionResult
  | AnimationPreviewResult
  | ShotPlanInspectionResult

/** Stable machine-readable inspection failure categories. */
export type InspectionErrorCode =
  | 'invalid-arguments'
  | 'unknown-clip'
  | 'unknown-face'
  | 'unknown-group'
  | 'unknown-node'
  | 'unknown-part'
  | 'unknown-camera'
  | 'missing-texture'
  | 'stale-revision'
  | 'cancelled'
  | 'simplify-scope-too-large'
  | 'primitive-segments-scope-too-large'
  | 'part-scope-too-large'
  | 'pack-scope-too-large'
  | 'worker-unavailable'

/** Machine-readable inspection failure payload. */
export interface InspectionFailure {
  code: InspectionErrorCode
  message: string
}

/** Typed direct-API inspection failure. */
export class InspectionError extends Error {
  readonly code: InspectionErrorCode

  constructor(code: InspectionErrorCode, message: string) {
    super(message)
    this.name = 'InspectionError'
    this.code = code
  }
}

/** One problem in an inspection query argument. */
export interface InspectionQueryIssue {
  code: 'invalid-arguments'
  /** Full path from the query root, such as `cursor.offset`. */
  path: string
  /** Offending query field, such as `cursor` or `kind`. */
  field: string
  message: string
  /** Optional bounded repair guidance; static text only. */
  guidance?: string
  /** Optional allowlisted values for a recognized field. */
  allowedValues?: string[]
  /** Optional canonical example query (JSON text). */
  example?: string
  /** Optional canonical `get_modeling_reference` call. */
  reference?: string
}

/** Typed invalid-arguments failure raised by `parseInspectionQuery`. */
export class InspectionQueryValidationError extends InspectionError {
  declare readonly code: 'invalid-arguments'
  readonly issues: InspectionQueryIssue[]

  constructor(issues: InspectionQueryIssue[]) {
    const details = issues.map((issue) => `- ${issue.path}: ${issue.message}`)
    super('invalid-arguments', `Invalid inspection query:\n${details.join('\n')}`)
    this.name = 'InspectionQueryValidationError'
    this.issues = issues
  }
}

/** Stable machine-readable validation error categories. */
export type EditDslIssueCode =
  | 'invalid-skin-row'
  | 'invalid-skin-bind'
  | 'invalid-skin-weights'
  | 'invalid-procedural-chain'
  | 'invalid-weight-transfer'
  | 'invalid-component-replacement'
  | 'invalid-weighted-module'
  | 'unknown-slot'
  | 'stale-source'
  | 'invalid-envelope'
  | 'unknown-field'
  | 'missing-field'
  | 'unsupported-version'
  | 'invalid-revision'
  | 'invalid-label'
  | 'invalid-compact-result'
  | 'invalid-digest'
  | 'digest-mismatch'
  | 'empty-batch'
  | 'batch-too-large'
  | 'invalid-command'
  | 'invalid-selector'
  | 'invalid-palette-mappings'
  | 'invalid-palette-mapping'
  | 'invalid-palette-alpha'
  | 'duplicate-palette-source'
  | 'overlapping-palette-ranges'
  | 'unknown-command'
  | 'invalid-id'
  | 'invalid-axis'
  | 'invalid-degrees'
  | 'invalid-target'
  | 'invalid-preserve-world'
  | 'invalid-preserve-motion'
  | 'invalid-factor'
  | 'invalid-segments'
  | 'invalid-thickness'
  | 'invalid-color'
  | 'invalid-smooth-shading'
  | 'invalid-transform'
  | 'invalid-name'
  | 'invalid-frame'
  | 'invalid-loop'
  | 'invalid-clip-update'
  | 'invalid-part-update'
  | 'invalid-metadata'
  | 'invalid-asset-profile'
  | 'invalid-root-group'
  | 'invalid-span'
  | 'invalid-role'
  | 'unknown-socket'
  | 'unknown-moving-root'
  | 'moving-socket-outside-root'
  | 'target-in-moving-subtree'
  | 'role-mismatch'
  | 'animated-target'
  | 'invalid-roll'
  | 'invalid-offset'
  | 'duplicate-socket-name'
  | 'duplicate-id'
  | 'unknown-camera'
  | 'camera-locked'
  | 'camera-in-use'
  | 'camera-projection-incompatible'
  | 'invalid-lens'
  | 'unknown-group'
  | 'group-not-empty'
  | 'invalid-parent'
  | 'reparent-cycle'
  | 'keyed-subtree'
  | 'keyed-target'
  | 'pivot-not-representable'
  | 'singular-parent'
  | 'reparent-shear'
  | 'animated-parent'
  | 'motion-conversion-unsupported'
  | 'invalid-shape'
  | 'invalid-draw-shapes'
  | 'paint-cost-exceeded'
  | 'invalid-paint-pattern'
  | 'invalid-density'
  | 'invalid-palette'
  | 'invalid-tone-variation'
  | 'invalid-coordinate-space'
  | 'invalid-pixel-coordinate'
  | 'unknown-primitive'
  | 'unknown-part'
  | 'part-locked'
  | 'unknown-face'
  | 'foreign-face'
  | 'unmapped-face'
  | 'missing-texture'
  | 'editor-busy'
  | 'invalid-paint-region'
  | 'invalid-relief-scope'
  | 'invalid-relief-strength'
  | 'invalid-height-value'
  | 'relief-edit-too-large'
  | 'missing-relief'
  | 'duplicate-clip'
  | 'unknown-clip'
  | 'duplicate-material'
  | 'unknown-material'
  | 'material-in-use'
  | 'invalid-material-update'
  | 'invalid-material-appearance'
  | 'invalid-presentation'
  | 'invalid-point-lights'
  | 'unknown-node'
  | 'frame-out-of-range'
  | 'missing-key'
  | 'key-collision'
  | 'clip-truncates-keys'
  | 'paint-allocation-failed'
  | 'copy-failed'
  | 'edit-failed'
  | 'invalid-rig-root'
  | 'invalid-rig-namespace'
  | 'invalid-replace'
  | 'shared-rig-exists'
  | 'clip-not-looping'
  | 'part-hidden'
  | 'unknown-vertex'
  | 'unknown-edge'
  | 'invalid-vertex-pair'
  | 'invalid-vertex-ids'
  | 'invalid-delta'
  | 'invalid-amplitude'
  | 'invalid-taper-factor'
  | 'invalid-bend-angle'
  | 'parent-shear'
  | 'invalid-separation'
  | 'distribute-placement-failed'
  | 'collapsed-geometry'
  | 'invalid-distance'
  | 'unsupported-geometry'
  | 'invalid-dimensions'
  | 'zero-extent'
  | 'invalid-loft-stations'
  | 'degenerate-loft-stations'
  | 'mismatched-loft-points'
  | 'clockwise-loft-section'
  | 'invalid-loft-section'
  | 'degenerate-loft-section'
  | 'self-intersecting-loft-section'
  | 'invalid-loft-caps'
  | 'invalid-loft-profile-mode'
  | 'invalid-loft-axis'
  | 'invalid-loft-interpolation'
  | 'invalid-loft-subdivisions'
  | 'invalid-parametric-station'
  | 'invalid-outline-station'
  | 'invalid-loft-cap'
  | 'invalid-loft-dimension'
  | 'collapsed-loft-cell'
  | 'reversed-loft-cell'
  | 'invalid-loft-sample'
  | 'invalid-mesh'
  | 'invalid-topology'
  | 'invalid-sheet-size'
  | 'already-mapped'
  | 'zero-projection-area'
  | 'invalid-plane'
  | 'invalid-flip'
  | 'collapsed-face'
  | 'mismatched-sheet'
  | 'atlas-texture-target'
  | 'uv-out-of-bounds'
  | 'invalid-sheet-layout'
  | 'layout-locked'
  | 'invalid-edge-length'
  | 'invalid-face-ids'
  | 'invalid-face-reference'
  | 'invalid-cut-direction'
  | 'invalid-cut-fraction'
  | 'invalid-bevel-width'
  | 'ineligible-cut'
  | 'ineligible-bevel'
  | 'unsupported-paint-mapping'
  | 'invalid-part-ids'
  | 'invalid-node-ids'
  | 'transform-not-representable'
  | 'not-siblings'
  | 'invalid-destination'
  | 'ineligible-weld'
  | 'weld-failed'
  | 'weld-cancelled'
  | 'weld-timeout'
  | 'weld-async-required'
  | 'invalid-count'
  | 'invalid-source-inclusion'
  | 'invalid-sweep'
  | 'invalid-phase'
  | 'invalid-rotation-alignment'
  | 'expansion-budget-exceeded'
  | 'mirror-group-rig-member'
  | 'duplicate-group-rig-member'
  | 'delete-group-rig-member'
  | 'invalid-link-mode'
  | 'linked-instance'
  | 'skinned-edit-blocked'
  | 'unknown-instance'
  | 'topology-mismatch'
  | 'paint-override-conflict'
  | 'invalid-seed'
  | 'invalid-bounds'
  | 'invalid-rotation-range'
  | 'invalid-scale-range'
  | 'scatter-placement-failed'
  | 'invalid-arc-radius'
  | 'invalid-arc-tube-radius'
  | 'invalid-arc-span'
  | 'invalid-arc-caps'
  | 'invalid-surface-points'
  | 'invalid-surface-wrap'
  | 'invalid-surface-interpolation'
  | 'collapsed-surface-cell'
  | 'reversed-surface-cell'
  | 'invalid-exponent'
  | 'invalid-corner-radius'
  | 'invalid-corner-height'
  | 'invalid-lathe-profile'
  | 'invalid-lathe-radius'
  | 'invalid-lathe-height'
  | 'invalid-lathe-pole'
  | 'invalid-lathe-closure'
  | 'degenerate-lathe-segment'
  | 'self-intersecting-lathe-profile'
  | 'invalid-contour'
  | 'invalid-contour-radial'
  | 'invalid-contour-axial'
  | 'degenerate-contour'
  | 'degenerate-bore'
  | 'self-intersecting-contour'
  | 'invalid-sweep-path'
  | 'degenerate-sweep-path'
  | 'reversed-sweep-path'
  | 'invalid-sweep-section'
  | 'invalid-section-axis'
  | 'invalid-extrusion-offset'
  | 'invalid-panel-quad'
  | 'invalid-wrap-range'
  | 'incompatible-cylinder'
  | 'invalid-panel-gap'
  | 'invalid-panel-grid'
  | 'invalid-panel-thickness'
  | 'degenerate-sweep-section'
  | 'self-intersecting-sweep-section'
  | 'invalid-sweep-closure'
  | 'invalid-sweep-caps'
  | 'invalid-sweep-path-interpolation'
  | 'invalid-sweep-path-steps'
  | 'invalid-face-selector'
  | 'face-selector-too-large'
  | 'invalid-gradient-direction'
  | 'invalid-gradient-stop'
  | 'invalid-stripe-palette'
  | 'invalid-stripe-period'
  | 'invalid-stripe-phase'
  | 'invalid-turns'
  | 'invalid-animate-range'
  | 'invalid-rotation-conflict'
  | 'animate-rotation-conflict'
  | 'animate-rotation-range-too-short'
  | 'animate-rotation-key-cap'
  | 'animate-orbit-conflict'
  | 'animate-orbit-range-too-short'
  | 'animate-orbit-key-cap'
  | 'animate-oscillate-conflict'
  | 'animate-oscillate-range-too-short'
  | 'animate-oscillate-key-cap'
  | 'animate-pulse-conflict'
  | 'animate-pulse-range-too-short'
  | 'animate-pulse-key-cap'
  | 'animate-total-key-cap'
  | 'invalid-cycles'
  | 'invalid-phase-cycles'
  | 'invalid-stagger-cycles'
  | 'invalid-node-ids'
  | 'invalid-direction'
  | 'invalid-amplitude'
  | 'invalid-taper-factor'
  | 'invalid-taper-form'
  | 'invalid-taper-profile'
  | 'invalid-taper-interpolation'
  | 'invalid-taper-region'
  | 'invalid-bend-angle'
  | 'invalid-twist-angle'
  | 'invalid-twist-region'
  | 'invalid-shear-factor'
  | 'invalid-shear-region'
  | 'invalid-smooth-strength'
  | 'invalid-smooth-iterations'
  | 'invalid-smooth-region'
  | 'invalid-displace-seed'
  | 'invalid-displace-amplitude'
  | 'invalid-displace-region'
  | 'ambiguous-normal'
  | 'invalid-max-distance'
  | 'no-hit'
  | 'singular-transform'
  | 'parent-shear'
  | 'invalid-separation'
  | 'distribute-placement-failed'
  | 'invalid-pulse-amplitude'
  | 'invalid-align-rotation'
  | 'invalid-motion-conflict'
  | 'invalid-part-scope'
  | 'part-scope-too-large'
  | 'invalid-preview-revision'
  | 'invalid-subtree'
  | 'stale-preview'
  | 'simplify-scope-too-large'
  | 'simplify-part-skipped'
  | 'invalid-simplify-scope'
  | 'pack-scope-too-large'
  | 'pack-part-skipped'
  | 'invalid-pack-scope'
  | 'invalid-solid-island-size'
  | 'invalid-gutter'
  | 'pack-overflow'
  | 'pack-unsupported-uv'
  | 'pack-no-scope'
  | 'primitive-segments-scope-too-large'
  | 'primitive-segments-part-skipped'
  | 'invalid-primitive-segments-scope'
  | 'invalid-recipe'
  | 'unknown-recipe'
  | 'recipe-malformed'
  | 'recipe-stale'
  | 'recipe-conflict'
  | 'invalid-recipe-update'
  | 'recipe-rebuild-failed'
  | 'invalid-preset'
  | 'no-detail-faces'

/** One validation problem, addressed by path and command index. */
export interface EditDslIssue {
  code: EditDslIssueCode
  /** Full path from the request root, such as `commands[2].partId`. */
  path: string
  /** Zero-based command index, or null for envelope-level issues. */
  commandIndex: number | null
  /** Offending envelope or command field, such as `partId` or `color`. */
  field: string
  message: string
  /**
   * Optional bounded repair guidance for recognized mistakes. Static
   * checked-in text only; request text is never interpolated.
   */
  guidance?: string
  /** Optional canonical replacement from a checked-in alias map. */
  suggestion?: string
  /** Optional allowlisted values for an enum, index or projection field. */
  allowedValues?: string[]
  /** Optional canonical schema-valid command/query example (JSON text). */
  example?: string
  /** Optional canonical `get_modeling_reference` call. */
  reference?: string
  /** Optional schema-valid single/two-chunk batch containing `example`. */
  batchExample?: string
  /**
   * Clip ids affected by a camera-track or camera-cut reference conflict
   * (`camera-in-use` on remove; `camera-projection-incompatible` on
   * projection-changing replace), in document order.
   */
  affectedClipIds?: string[]
}

/** Bounded repair metadata attached to recognized validation mistakes. */
interface EditDslRepair {
  guidance: string
  suggestion?: string
  allowedValues?: readonly string[]
  example?: string
  reference?: string
}

/** Normalize command names like the Rust reference alias lookup. */
function normalizeCommandName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const CANONICAL_COMMAND_NAMES: readonly string[] =
  EDIT_COMMAND_DECLARATIONS.map((declaration) => declaration.type)

/**
 * Curated command aliases mirroring `REFERENCE_COMMAND_ALIASES` in
 * `src-tauri/crates/modler-mcp/src/lib.rs`. Keys are normalized aliases; the
 * values are canonical command types. Request text is never echoed.
 */
export const EDIT_COMMAND_ALIASES: Readonly<Record<string, string>> =
  Object.freeze({
    'add box': 'add-part',
    'add cube': 'add-part',
    'add sphere': 'add-part',
    'add cylinder': 'add-part',
    'add plane': 'add-part',
    'add primitive': 'add-part',
    'make box': 'add-part',
    'create part': 'add-part',
    'move part': 'transform-part',
    'translate part': 'transform-part',
    'reposition part': 'transform-part',
    'rotate part': 'rotate-node',
    'spin part': 'rotate-node',
    'turn part': 'rotate-node',
    'paint face': 'fill-face',
    'color face': 'fill-face',
    'colour face': 'fill-face',
    'move group': 'transform-group',
    'position group': 'transform-group',
    'spin group': 'rotate-group',
    'copy part': 'duplicate-part',
    'copy group': 'duplicate-group',
    'make clip': 'create-clip',
    'new clip': 'create-clip',
    'make material': 'create-material',
    'new material': 'create-material',
    'apply material': 'assign-material',
    'set keyframe': 'set-key',
    'orbit part': 'animate-orbit',
    'make row': 'linear-array',
    'paint shape': 'draw-face-shape',
    'map face': 'make-face-paintable',
    'put on face': 'place-on-face',
    'make group': 'create-group',
    'move parts': 'transform-parts',
  })

/** Checked-in minimal canonical command examples (same as reference minima). */
const COMMAND_REPAIR_EXAMPLES: Readonly<Record<string, string>> =
  Object.freeze({
    'add-part':
      '{"type":"add-part","partId":"part-1","primitive":"box","position":{"x":0,"y":0,"z":0}}',
    'transform-part':
      '{"type":"transform-part","partId":"part-1","position":{"x":1,"y":0,"z":0}}',
    'rotate-node':
      '{"type":"rotate-node","nodeId":"part-1","axis":{"x":0,"y":1,"z":0},"degrees":90}',
    'rotate-group':
      '{"type":"rotate-group","groupId":"group-1","axis":{"x":0,"y":1,"z":0},"degrees":90}',
    'transform-group':
      '{"type":"transform-group","groupId":"group-1","position":{"x":0,"y":1,"z":0}}',
    'create-group':
      '{"type":"create-group","groupId":"group-1","name":"Group 1"}',
    'transform-parts':
      '{"type":"transform-parts","partIds":["part-1","part-2"],"translation":{"x":1,"y":0,"z":0}}',
    'fill-face':
      '{"type":"fill-face","faceRef":{"partId":"part-1","name":"top"},"color":[200,50,50,255]}',
    'make-face-paintable':
      '{"type":"make-face-paintable","faceRef":{"partId":"part-1","name":"top"}}',
    'draw-face-shape':
      '{"type":"draw-face-shape","faceRef":{"partId":"part-1","name":"top"},"kind":"line","space":"face","start":{"x":0,"y":0},"end":{"x":1,"y":1},"color":[255,255,255,255]}',
    'place-on-face':
      '{"type":"place-on-face","nodeId":"part-roof","faceRef":{"partId":"part-building","name":"top"}}',
    'duplicate-part':
      '{"type":"duplicate-part","partId":"part-1","newPartId":"part-1-copy"}',
    'duplicate-group':
      '{"type":"duplicate-group","groupId":"group-1","idPrefix":"copy"}',
    'create-clip':
      '{"type":"create-clip","clipId":"clip-1","name":"Clip 1","endFrame":24,"loop":true}',
    'create-material':
      '{"type":"create-material","materialId":"mat-1","name":"Material 1","color":[200,200,200,255]}',
    'assign-material':
      '{"type":"assign-material","selector":{"partId":"part-1"},"materialId":"mat-1"}',
    'set-key':
      '{"type":"set-key","clipId":"clip-1","nodeId":"part-1","frame":0,"position":{"x":0,"y":0,"z":0},"rotation":{"x":0,"y":0,"z":0,"w":1}}',
    'animate-orbit':
      '{"type":"animate-orbit","clipId":"clip-orbit","nodeIds":["part-1"],"axis":"y","pivot":{"x":0,"y":0,"z":0},"cycles":1,"startFrame":0,"endFrame":24}',
    'linear-array':
      '{"type":"linear-array","partId":"part-1","offset":{"x":1,"y":0,"z":0},"count":4,"idPrefix":"row"}',
    'set-dimensions':
      '{"type":"set-dimensions","partId":"part-1","dimensions":{"x":2}}',
  })

/** Canonical scale-object examples for commands that accept `scale`. */
const COMMAND_SCALE_EXAMPLES: Readonly<Record<string, string>> =
  Object.freeze({
    'add-part':
      '{"type":"add-part","partId":"part-1","primitive":"box","position":{"x":0,"y":0,"z":0},"scale":{"x":2,"y":2,"z":2}}',
    'transform-part':
      '{"type":"transform-part","partId":"part-1","scale":{"x":2,"y":2,"z":2}}',
    'create-group':
      '{"type":"create-group","groupId":"group-1","name":"Group 1","scale":{"x":2,"y":2,"z":2}}',
    'transform-group':
      '{"type":"transform-group","groupId":"group-1","scale":{"x":2,"y":2,"z":2}}',
    'transform-parts':
      '{"type":"transform-parts","partIds":["part-1","part-2"],"scale":{"x":2,"y":2,"z":2}}',
    'set-key':
      '{"type":"set-key","clipId":"clip-1","nodeId":"part-1","frame":0,"position":{"x":0,"y":0,"z":0},"rotation":{"x":0,"y":0,"z":0,"w":1},"scale":{"x":2,"y":2,"z":2}}',
  })

function modelingReferenceCall(
  referenceArguments: Readonly<Record<string, string>>,
): string {
  return `get_modeling_reference ${JSON.stringify(referenceArguments)}`
}

function commandRepairForType(commandType: string): EditDslRepair {
  const normalized = normalizeCommandName(commandType)
  const aliased = EDIT_COMMAND_ALIASES[normalized]
  const canonical =
    aliased ??
    CANONICAL_COMMAND_NAMES.find(
      (candidate) => normalizeCommandName(candidate) === normalized,
    )
  if (canonical !== undefined) {
    const example = COMMAND_REPAIR_EXAMPLES[canonical]
    return {
      suggestion: canonical,
      guidance: `Use the canonical command type "${canonical}" instead.`,
      ...(example === undefined ? {} : { example }),
      reference: modelingReferenceCall({ topic: 'command', name: canonical }),
    }
  }
  return {
    guidance:
      'Use a canonical command type; fetch the modeling reference index for the complete list.',
    reference: modelingReferenceCall({ topic: 'index' }),
  }
}

function sizeFieldRepair(
  value: Record<string, unknown>,
  knownFields: readonly string[],
): EditDslRepair {
  const setDimensionsExample = COMMAND_REPAIR_EXAMPLES['set-dimensions']
  const setDimensionsReference = modelingReferenceCall({
    topic: 'command',
    name: 'set-dimensions',
  })
  if (knownFields.includes('dimensions')) {
    return {
      suggestion: 'dimensions',
      guidance:
        '`size` is not this field; set-dimensions takes a dimensions object keyed by x, y and/or z with positive lengths.',
      example: setDimensionsExample,
      reference: setDimensionsReference,
    }
  }
  if (knownFields.includes('scale')) {
    const commandType =
      typeof value.type === 'string' && CANONICAL_COMMAND_NAMES.includes(value.type)
        ? value.type
        : undefined
    const scaleExample =
      commandType === undefined ? undefined : COMMAND_SCALE_EXAMPLES[commandType]
    return {
      suggestion: 'scale',
      guidance:
        '`size` is not a field here. Use `scale` as a positive { x, y, z } multiplier, or issue a separate set-dimensions command for exact part-local lengths.',
      ...(scaleExample === undefined
        ? setDimensionsExample === undefined
          ? {}
          : { example: setDimensionsExample }
        : { example: scaleExample }),
      reference: setDimensionsReference,
    }
  }
  return {
    guidance:
      '`size` is not a field here. Use `scale` where supported as a { x, y, z } multiplier, or `set-dimensions` for exact part-local lengths.',
    ...(setDimensionsExample === undefined
      ? {}
      : { example: setDimensionsExample }),
    reference: setDimensionsReference,
  }
}

function unknownFieldRepair(
  value: Record<string, unknown>,
  field: string,
  knownFields: readonly string[],
): EditDslRepair | undefined {
  return field === 'size' ? sizeFieldRepair(value, knownFields) : undefined
}

const POSITION_ARRAY_REPAIR: EditDslRepair = {
  guidance:
    'Positions use a { x, y, z } object, not an array; convert [x, y, z] in that order.',
  example: COMMAND_REPAIR_EXAMPLES['transform-part'],
}

const ROTATION_MISSING_W_REPAIR: EditDslRepair = {
  guidance:
    'Rotations are XYZW quaternions { x, y, z, w }; w is the scalar component. Use rotate-node for axis/degrees rotation instead of guessing.',
  example: COMMAND_REPAIR_EXAMPLES['set-key'],
  reference: modelingReferenceCall({ topic: 'command', name: 'rotate-node' }),
}

const COLOR_REPAIR: EditDslRepair = {
  guidance:
    'Colors are RGBA arrays [r, g, b, a] of four integers from 0 through 255; use an array, not an object or string.',
  example: COMMAND_REPAIR_EXAMPLES['fill-face'],
}

function batchExampleForIssue(
  path: string,
  example: string,
): string | undefined {
  const transaction = path.startsWith('chunks[')
  if (!transaction && !path.startsWith('commands[')) return undefined
  try {
    const command = JSON.parse(example) as unknown
    if (!isRecord(command) || typeof command.type !== 'string') {
      return undefined
    }
    const envelope = transaction
      ? { dslVersion: 1, baseRevision: 0, chunks: [{ commands: [command] }] }
      : { dslVersion: 1, baseRevision: 0, commands: [command] }
    return JSON.stringify(envelope)
  } catch {
    return undefined
  }
}

export class EditBatchValidationError extends Error {
  readonly issues: EditDslIssue[]

  constructor(issues: EditDslIssue[]) {
    const details = issues.map(
      (issue) => `- ${issue.path}: ${issue.message}`,
    )
    super(`Invalid edit batch:\n${details.join('\n')}`)
    this.name = 'EditBatchValidationError'
    this.issues = issues
  }
}

const BATCH_FIELDS = EDIT_BATCH_ENVELOPE_DECLARATION.fields

/** Transaction envelope fields; `commands` is intentionally absent. */
const TRANSACTION_BATCH_FIELDS =
  EDIT_BATCH_ENVELOPE_DECLARATION.transactionFields

/** One transaction chunk carries only its ordered commands. */
const CHUNK_FIELDS = ['commands'] as const
const ADD_PART_FIELDS = ADD_PART_DECLARATION.fields.map((field) => field.name)
const TRANSFORM_PART_FIELDS = TRANSFORM_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_GROUP_FIELDS = CREATE_GROUP_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_SOCKET_FIELDS = CREATE_SOCKET_DECLARATION.fields.map(
  (field) => field.name,
)
const SNAP_SOCKETS_FIELDS = SNAP_SOCKETS_DECLARATION.fields.map(
  (field) => field.name,
)
const SAVE_CAMERA_FIELDS = SAVE_CAMERA_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_PRESENTATION_FIELDS = SET_PRESENTATION_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_CAMERA_KEY_FIELDS = SET_CAMERA_KEY_DECLARATION.fields.map(
  (field) => field.name,
)
const REPLACE_CAMERA_KEYS_FIELDS = REPLACE_CAMERA_KEYS_DECLARATION.fields.map(
  (field) => field.name,
)
const MOVE_CAMERA_KEY_FIELDS = MOVE_CAMERA_KEY_DECLARATION.fields.map(
  (field) => field.name,
)
const DELETE_CAMERA_KEY_FIELDS = DELETE_CAMERA_KEY_DECLARATION.fields.map(
  (field) => field.name,
)
const BIND_CAMERA_FIELDS = BIND_CAMERA_DECLARATION.fields.map(
  (field) => field.name,
)
const DETACH_CAMERA_FIELDS = DETACH_CAMERA_DECLARATION.fields.map(
  (field) => field.name,
)
const REPARENT_NODE_FIELDS = REPARENT_NODE_DECLARATION.fields.map(
  (field) => field.name,
)
const TRANSFORM_GROUP_FIELDS = TRANSFORM_GROUP_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_WORLD_TRANSFORM_FIELDS = SET_WORLD_TRANSFORM_DECLARATION.fields.map(
  (field) => field.name,
)
const ROTATE_GROUP_FIELDS = ROTATE_GROUP_DECLARATION.fields.map(
  (field) => field.name,
)
const ROTATE_NODE_FIELDS = ROTATE_NODE_DECLARATION.fields.map(
  (field) => field.name,
)
const ALIGN_AXIS_FIELDS = ALIGN_AXIS_DECLARATION.fields.map(
  (field) => field.name,
)
const LOOK_AT_FIELDS = LOOK_AT_DECLARATION.fields.map(
  (field) => field.name,
)
const OFFSET_ALONG_AXIS_FIELDS = OFFSET_ALONG_AXIS_DECLARATION.fields.map(
  (field) => field.name,
)
const FIT_BETWEEN_FIELDS = FIT_BETWEEN_DECLARATION.fields.map(
  (field) => field.name,
)
const ATTACH_TO_NODE_FIELDS = ATTACH_TO_NODE_DECLARATION.fields.map(
  (field) => field.name,
)
const PLACE_ON_FACE_FIELDS = PLACE_ON_FACE_DECLARATION.fields.map(
  (field) => field.name,
)
const DISTRIBUTE_ALONG_AXIS_FIELDS = DISTRIBUTE_ALONG_AXIS_DECLARATION.fields.map(
  (field) => field.name,
)
const ROTATE_AROUND_POINT_FIELDS = ROTATE_AROUND_POINT_DECLARATION.fields.map(
  (field) => field.name,
)
const RESIZE_PART_FIELDS = RESIZE_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_PART_FIELDS = SET_PART_DECLARATION.fields.map((field) => field.name)
const BULK_EDIT_PARTS_FIELDS = BULK_EDIT_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const BULK_PART_SCOPE_FIELDS = [
  'partIds',
  'groupId',
  'includeDescendants',
  'nameFilter',
] as const
const SET_METADATA_FIELDS = SET_METADATA_DECLARATION.fields.map((field) => field.name)
const SET_ASSET_PROFILE_FIELDS =
  SET_ASSET_PROFILE_DECLARATION.fields.map((field) => field.name)
const SET_PIVOT_FIELDS = SET_PIVOT_DECLARATION.fields.map(
  (field) => field.name,
)
const DELETE_PART_FIELDS = DELETE_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const DELETE_GROUP_FIELDS = DELETE_GROUP_DECLARATION.fields.map(
  (field) => field.name,
)
const DUPLICATE_PART_FIELDS = DUPLICATE_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const FILL_FACE_FIELDS = FILL_FACE_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_CLIP_FIELDS = CREATE_CLIP_DECLARATION.fields.map(
  (field) => field.name,
)
const UPDATE_CLIP_FIELDS = UPDATE_CLIP_DECLARATION.fields.map(
  (field) => field.name,
)
const DELETE_CLIP_FIELDS = DELETE_CLIP_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_KEY_FIELDS = SET_KEY_DECLARATION.fields.map((field) => field.name)
const MOVE_KEY_FIELDS = MOVE_KEY_DECLARATION.fields.map(
  (field) => field.name,
)
const DELETE_KEY_FIELDS = DELETE_KEY_DECLARATION.fields.map(
  (field) => field.name,
)
const ANIMATE_ROTATION_FIELDS = ANIMATE_ROTATION_DECLARATION.fields.map(
  (field) => field.name,
)
const ANIMATE_ORBIT_FIELDS = ANIMATE_ORBIT_DECLARATION.fields.map(
  (field) => field.name,
)
const ANIMATE_OSCILLATE_FIELDS = ANIMATE_OSCILLATE_DECLARATION.fields.map(
  (field) => field.name,
)
const ANIMATE_PULSE_FIELDS = ANIMATE_PULSE_DECLARATION.fields.map(
  (field) => field.name,
)
const SIMPLIFY_PARTS_FIELDS = SIMPLIFY_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const PACK_PARTS_FIELDS = PACK_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_PRIMITIVE_SEGMENTS_FIELDS =
  SET_PRIMITIVE_SEGMENTS_DECLARATION.fields.map((field) => field.name)
const DISTRIBUTE_DETAILS_FIELDS = DISTRIBUTE_DETAILS_DECLARATION.fields.map(
  (field) => field.name,
)
const DETAIL_PRESET_FIELDS = DETAIL_PRESET_DECLARATION.fields.map(
  (field) => field.name,
)
const CONNECT_POINTS_FIELDS = CONNECT_POINTS_DECLARATION.fields.map(
  (field) => field.name,
)
const BEND_PART_FIELDS = BEND_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const TAPER_PART_FIELDS = TAPER_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const TWIST_PART_FIELDS = TWIST_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const SHEAR_PART_FIELDS = SHEAR_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const SMOOTH_PART_FIELDS = SMOOTH_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const DISPLACE_PART_FIELDS = DISPLACE_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const SUBDIVIDE_PART_FIELDS = SUBDIVIDE_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const SHELL_PART_FIELDS = SHELL_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const CONFORM_PART_FIELDS = CONFORM_PART_DECLARATION.fields.map(
  (field) => field.name,
)
const BRIDGE_LOOPS_FIELDS = BRIDGE_LOOPS_DECLARATION.fields.map(
  (field) => field.name,
)
const RANDOMIZE_VERTICES_FIELDS = RANDOMIZE_VERTICES_DECLARATION.fields.map(
  (field) => field.name,
)
const MOVE_VERTICES_FIELDS = MOVE_VERTICES_DECLARATION.fields.map(
  (field) => field.name,
)
const PULL_FACE_FIELDS = PULL_FACE_DECLARATION.fields.map(
  (field) => field.name,
)
const INSET_FACE_FIELDS = INSET_FACE_DECLARATION.fields.map(
  (field) => field.name,
)
const ALIGN_PARTS_FIELDS = ALIGN_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_DIMENSIONS_FIELDS = SET_DIMENSIONS_DECLARATION.fields.map(
  (field) => field.name,
)
const LOFT_PROFILE_FIELDS = LOFT_PROFILE_DECLARATION.fields.map(
  (field) => field.name,
)
const ADD_MESH_FIELDS = ADD_MESH_DECLARATION.fields.map(
  (field) => field.name,
)
const ADD_MESH_FACE_FIELDS = [
  'indices',
  'baseColor',
  'smoothShading',
  'materialId',
  'mapping',
]
const ADD_MESH_FACE_MAPPING_FIELDS = ['textureId', 'slot', 'uvs']
const ADD_MESH_FACE_UV_FIELDS = ['u', 'v']
const ALLOCATE_FACE_REGION_FIELDS = ALLOCATE_FACE_REGION_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_PAINT_SHEET_FIELDS = CREATE_PAINT_SHEET_DECLARATION.fields.map(
  (field) => field.name,
)
const PROJECT_UV_FIELDS = PROJECT_UV_DECLARATION.fields.map(
  (field) => field.name,
)
const TRANSFORM_UV_FIELDS = TRANSFORM_UV_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_SHEET_LAYOUT_FIELDS = SET_SHEET_LAYOUT_DECLARATION.fields.map(
  (field) => field.name,
)
const MAKE_FACE_PAINTABLE_FIELDS = MAKE_FACE_PAINTABLE_DECLARATION.fields.map(
  (field) => field.name,
)
const DRAW_FACE_SHAPE_FIELDS = DRAW_FACE_SHAPE_DECLARATION.fields.map(
  (field) => field.name,
)
const DRAW_FACE_SHAPES_FIELDS = DRAW_FACE_SHAPES_DECLARATION.fields.map(
  (field) => field.name,
)
const DRAW_FACE_SHAPE_ENTRY_FIELDS = ['kind', 'start', 'end', 'color', 'space']
const GENERATE_HEIGHT_FROM_PAINT_FIELDS =
  GENERATE_HEIGHT_FROM_PAINT_DECLARATION.fields.map((field) => field.name)
const DRAW_HEIGHT_SHAPE_FIELDS = DRAW_HEIGHT_SHAPE_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_RELIEF_STRENGTH_FIELDS = SET_RELIEF_STRENGTH_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_RELIEF_ENABLED_FIELDS = SET_RELIEF_ENABLED_DECLARATION.fields.map(
  (field) => field.name,
)
const REMOVE_RELIEF_FIELDS = REMOVE_RELIEF_DECLARATION.fields.map(
  (field) => field.name,
)
const PAINT_PATTERN_FIELDS = PAINT_PATTERN_DECLARATION.fields.map(
  (field) => field.name,
)
const INDUSTRIAL_PANELS_FIELDS = INDUSTRIAL_PANELS_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_GROUP_PIVOT_FIELDS = SET_GROUP_PIVOT_DECLARATION.fields.map(
  (field) => field.name,
)
const CAPTURE_SHARED_RIG_FIELDS = CAPTURE_SHARED_RIG_DECLARATION.fields.map(
  (field) => field.name,
)
const CLEAR_SHARED_RIG_FIELDS = CLEAR_SHARED_RIG_DECLARATION.fields.map(
  (field) => field.name,
)
const BIND_SKIN_FIELDS = BIND_SKIN_DECLARATION.fields.map((field) => field.name)
const SET_SKIN_WEIGHTS_FIELDS = SET_SKIN_WEIGHTS_DECLARATION.fields.map((field) => field.name)
const BIND_PROCEDURAL_CHAIN_FIELDS = BIND_PROCEDURAL_CHAIN_DECLARATION.fields.map((field) => field.name)
const TRANSFER_WEIGHTS_FIELDS = TRANSFER_WEIGHTS_DECLARATION.fields.map((field) => field.name)
const REPLACE_COMPONENT_FIELDS = REPLACE_COMPONENT_DECLARATION.fields.map((field) => field.name)
const EXCHANGE_WEIGHTED_MODULE_FIELDS = EXCHANGE_WEIGHTED_MODULE_DECLARATION.fields.map((field) => field.name)
const CLOSE_LOOP_FIELDS = CLOSE_LOOP_DECLARATION.fields.map(
  (field) => field.name,
)
const REPEAT_NODE_TRACKS_FIELDS = REPEAT_NODE_TRACKS_DECLARATION.fields.map(field => field.name)
const SET_EDGE_LENGTH_FIELDS = SET_EDGE_LENGTH_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_FACE_SHADING_FIELDS = SET_FACE_SHADING_DECLARATION.fields.map(
  (field) => field.name,
)
const CUT_FACE_FIELDS = CUT_FACE_DECLARATION.fields.map((field) => field.name)
const BEVEL_EDGE_FIELDS = BEVEL_EDGE_DECLARATION.fields.map(
  (field) => field.name,
)
const TRANSFORM_PARTS_FIELDS = TRANSFORM_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const GROUP_PARTS_FIELDS = GROUP_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const WELD_PARTS_FIELDS = WELD_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const LINEAR_ARRAY_FIELDS = LINEAR_ARRAY_DECLARATION.fields.map(
  (field) => field.name,
)
const RADIAL_ARRAY_FIELDS = RADIAL_ARRAY_DECLARATION.fields.map(
  (field) => field.name,
)
const RADIAL_GROUP_ARRAY_FIELDS = RADIAL_GROUP_ARRAY_DECLARATION.fields.map(
  (field) => field.name,
)
const MIRROR_GROUP_FIELDS = MIRROR_GROUP_DECLARATION.fields.map(
  (field) => field.name,
)
const SET_INSTANCE_MATERIAL_OVERRIDE_FIELDS =
  SET_INSTANCE_MATERIAL_OVERRIDE_DECLARATION.fields.map((field) => field.name)
const SET_INSTANCE_PAINT_OVERRIDE_FIELDS =
  SET_INSTANCE_PAINT_OVERRIDE_DECLARATION.fields.map((field) => field.name)
const CLEAR_INSTANCE_PAINT_OVERRIDE_FIELDS =
  CLEAR_INSTANCE_PAINT_OVERRIDE_DECLARATION.fields.map((field) => field.name)
const REFRESH_INSTANCES_FIELDS = REFRESH_INSTANCES_DECLARATION.fields.map(
  (field) => field.name,
)
const MAKE_UNIQUE_FIELDS = MAKE_UNIQUE_DECLARATION.fields.map(
  (field) => field.name,
)
const INSTANCE_GROUP_FIELDS = INSTANCE_GROUP_DECLARATION.fields.map(
  (field) => field.name,
)
const INSTANCE_PLACEMENT_FIELDS = ['id', 'position', 'rotation', 'scale', 'name', 'materialOverrides']
const DUPLICATE_GROUP_FIELDS = DUPLICATE_GROUP_DECLARATION.fields.map(
  (field) => field.name,
)
const SCATTER_PARTS_FIELDS = SCATTER_PARTS_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_ARC_FIELDS = CREATE_ARC_DECLARATION.fields.map(
  (field) => field.name,
)
const LATHE_PROFILE_FIELDS = LATHE_PROFILE_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_SHAPE_FIELDS = CREATE_SHAPE_DECLARATION.fields.map(
  (field) => field.name,
)
const UPDATE_ANNULAR_RECIPE_FIELDS = UPDATE_ANNULAR_RECIPE_DECLARATION.fields.map(
  (field) => field.name,
)
const UPDATE_LONGITUDINAL_LOFT_FIELDS =
  UPDATE_LONGITUDINAL_LOFT_DECLARATION.fields.map((field) => field.name)
const BAKE_RECIPE_FIELDS = BAKE_RECIPE_DECLARATION.fields.map(
  (field) => field.name,
)
const UPDATE_RADIAL_ASSEMBLY_FIELDS =
  UPDATE_RADIAL_ASSEMBLY_DECLARATION.fields.map((field) => field.name)
const CREATE_SURFACE_FIELDS = CREATE_SURFACE_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_PAIRED_CONTROL_SURFACES_FIELDS =
  CREATE_PAIRED_CONTROL_SURFACES_DECLARATION.fields.map((field) => field.name)
const WRAP_AROUND_FIELDS = WRAP_AROUND_DECLARATION.fields.map(
  (field) => field.name,
)
const PANELIZE_QUAD_FIELDS = PANELIZE_QUAD_DECLARATION.fields.map(
  (field) => field.name,
)
const EXTRUDE_PROFILE_FIELDS = EXTRUDE_PROFILE_DECLARATION.fields.map(
  (field) => field.name,
)
const SWEEP_PROFILE_FIELDS = SWEEP_PROFILE_DECLARATION.fields.map(
  (field) => field.name,
)
const RECOLOR_FACES_FIELDS = RECOLOR_FACES_DECLARATION.fields.map(
  (field) => field.name,
)
const REMAP_SOLID_PALETTE_FIELDS = REMAP_SOLID_PALETTE_DECLARATION.fields.map(
  (field) => field.name,
)
const PAINT_GRADIENT_FIELDS = PAINT_GRADIENT_DECLARATION.fields.map(
  (field) => field.name,
)
const PAINT_STRIPES_FIELDS = PAINT_STRIPES_DECLARATION.fields.map(
  (field) => field.name,
)
const CREATE_MATERIAL_FIELDS = CREATE_MATERIAL_DECLARATION.fields.map(
  (field) => field.name,
)
const UPDATE_MATERIAL_FIELDS = UPDATE_MATERIAL_DECLARATION.fields.map(
  (field) => field.name,
)
const DELETE_MATERIAL_FIELDS = DELETE_MATERIAL_DECLARATION.fields.map(
  (field) => field.name,
)
const ASSIGN_MATERIAL_FIELDS = ASSIGN_MATERIAL_DECLARATION.fields.map(
  (field) => field.name,
)
const DETACH_MATERIAL_FIELDS = DETACH_MATERIAL_DECLARATION.fields.map(
  (field) => field.name,
)
const GRADIENT_STOP_FIELDS = ['offset', 'color'] as const
const FACE_SELECTOR_FIELDS = [
  'faceIds',
  'groupId',
  'partId',
  'includeDescendants',
  'faceIndexRange',
  'orientation',
] as const
const FACE_INDEX_RANGE_FIELDS = ['start', 'end'] as const
const FACE_ORIENTATION_FIELDS = ['axis', 'sign'] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isRevision = (value: unknown): value is ProjectRevision =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function issue(
  code: EditDslIssueCode,
  path: string,
  commandIndex: number | null,
  field: string,
  message: string,
  repair?: EditDslRepair,
): EditDslIssue {
  if (repair === undefined) {
    return { code, path, commandIndex, field, message }
  }
  const details = [
    repair.guidance,
    repair.example === undefined ? '' : `Example: ${repair.example}.`,
    repair.reference === undefined ? '' : `Reference: ${repair.reference}.`,
  ]
    .filter((part) => part.length > 0)
    .join(' ')
  const batchExample =
    repair.example === undefined
      ? undefined
      : batchExampleForIssue(path, repair.example)
  const repairFields: Partial<EditDslIssue> = {
    guidance: repair.guidance,
    ...(repair.suggestion === undefined
      ? {}
      : { suggestion: repair.suggestion }),
    ...(repair.allowedValues === undefined
      ? {}
      : { allowedValues: [...repair.allowedValues] }),
    ...(repair.example === undefined ? {} : { example: repair.example }),
    ...(repair.reference === undefined ? {} : { reference: repair.reference }),
    ...(batchExample === undefined ? {} : { batchExample }),
  }
  return {
    code,
    path,
    commandIndex,
    field,
    message: details.length > 0 ? `${message} ${details}` : message,
    ...repairFields,
  }
}

/** Reject keys that are not part of the versioned contract. */
function validateKnownFields(
  value: Record<string, unknown>,
  knownFields: readonly string[],
  path: string,
  commandIndex: number | null,
  issues: EditDslIssue[],
): void {
  for (const field of Object.keys(value)) {
    if (!knownFields.includes(field)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `unknown field "${field}"`,
          unknownFieldRepair(value, field, knownFields),
        ),
      )
    }
  }
}

function validateStableId(
  value: unknown,
  path: string,
  commandIndex: number | null,
  field: string,
  issues: EditDslIssue[],
): void {
  if (typeof value !== 'string') {
    issues.push(
      issue('invalid-id', path, commandIndex, field, 'expected a stable id string'),
    )
    return
  }

  if (value.length === 0 || value.length > MAX_STABLE_ID_LENGTH) {
    issues.push(
      issue(
        'invalid-id',
        path,
        commandIndex,
        field,
        `expected an id of 1-${MAX_STABLE_ID_LENGTH} characters`,
      ),
    )
    return
  }

  if (!STABLE_ID_PATTERN.test(value)) {
    issues.push(
      issue(
        'invalid-id',
        path,
        commandIndex,
        field,
        'expected an id that starts alphanumeric and contains only letters, digits, ".", "_" or "-"',
      ),
    )
  }
}

/**
 * Reference ids are exact stored values copied from inspection. They are not
 * held to the new-id grammar and are never trimmed; only blank values fail.
 */
function validateReferenceId(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0
  ) {
    issues.push(
      issue(
        'invalid-id',
        path,
        commandIndex,
        field,
        'expected a nonblank stored id string',
      ),
    )
  }
}

/** Require one exact stored reference-id field on a command. */
function validateRequiredReferenceId(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (!(field in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.${field}`,
        commandIndex,
        field,
        `missing ${field}`,
      ),
    )
  } else {
    validateReferenceId(
      command[field],
      `${path}.${field}`,
      commandIndex,
      field,
      issues,
    )
  }
}

/**
 * A parent group reference is either an exact nonblank stored id or null.
 * Supplying any other type is an invalid id.
 */
function validateNullableParentId(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (value === null) {
    return
  }
  validateReferenceId(value, path, commandIndex, field, issues)
}

/** Number of Unicode code points, independent of UTF-16 surrogate pairs. */
function codePointLength(value: string): number {
  return Array.from(value).length
}

/** Clip display names are nonblank, at most 120 code points, stored as-is. */
function validateName(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (typeof value !== 'string') {
    issues.push(
      issue('invalid-name', path, commandIndex, 'name', 'expected a name string'),
    )
    return
  }

  if (value.trim().length === 0) {
    issues.push(
      issue(
        'invalid-name',
        path,
        commandIndex,
        'name',
        'expected a name containing a non-whitespace character',
      ),
    )
    return
  }

  if (codePointLength(value) > MAX_CLIP_NAME_LENGTH) {
    issues.push(
      issue(
        'invalid-name',
        path,
        commandIndex,
        'name',
        `expected a name of at most ${MAX_CLIP_NAME_LENGTH} Unicode code points`,
      ),
    )
  }
}

function validateFrameValue(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  positive: boolean,
  issues: EditDslIssue[],
): void {
  const valid =
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (positive ? value > 0 : value >= 0)

  if (!valid) {
    issues.push(
      issue(
        'invalid-frame',
        path,
        commandIndex,
        field,
        positive
          ? 'expected a positive safe integer frame'
          : 'expected a nonnegative safe integer frame',
      ),
    )
  }
}

function validateLoop(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (typeof value !== 'boolean') {
    issues.push(
      issue('invalid-loop', path, commandIndex, 'loop', 'expected a boolean loop'),
    )
  }
}

/** Strict Vec3 for the new pose records: exact x/y/z members only. */
function validateStrictVec3(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        field,
        `expected a { x, y, z } ${field} object`,
        Array.isArray(value) ? POSITION_ARRAY_REPAIR : undefined,
      ),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['x', 'y', 'z'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          field,
          `unknown field "${key}"`,
        ),
      )
    }
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${axis}`,
          commandIndex,
          field,
          `expected ${field}.${axis} to be a finite number`,
        ),
      )
    }
  }
}

/** Strict positive Vec3 for scale multipliers: exact members, finite, > 0. */
function validateStrictPositiveScale(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'scale',
        'expected a { x, y, z } scale object',
      ),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['x', 'y', 'z'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          'scale',
          `unknown field "${key}"`,
        ),
      )
    }
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis]) || (value[axis] as number) <= 0) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${axis}`,
          commandIndex,
          'scale',
          `expected scale.${axis} to be a finite positive number`,
        ),
      )
    }
  }
}

/**
 * Strict quaternion for new pose records: exact x/y/z/w members, finite
 * components and a finite Math.hypot norm above the minimum.
 */
function validateStrictQuaternion(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        field,
        `expected a { x, y, z, w } ${field} object`,
      ),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['x', 'y', 'z', 'w'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          field,
          `unknown field "${key}"`,
        ),
      )
    }
  }

  let allFinite = true
  for (const axis of ['x', 'y', 'z', 'w'] as const) {
    if (!isFiniteNumber(value[axis])) {
      allFinite = false
      const missingW =
        axis === 'w' &&
        !('w' in value) &&
        ['x', 'y', 'z'].every((component) =>
          isFiniteNumber(value[component]),
        )
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${axis}`,
          commandIndex,
          field,
          `expected ${field}.${axis} to be a finite number`,
          missingW ? ROTATION_MISSING_W_REPAIR : undefined,
        ),
      )
    }
  }

  if (!allFinite) {
    return
  }

  const length = Math.hypot(
    value.x as number,
    value.y as number,
    value.z as number,
    value.w as number,
  )
  if (!Number.isFinite(length) || length <= MIN_QUATERNION_LENGTH) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        field,
        `expected a ${field} quaternion with finite norm greater than ${MIN_QUATERNION_LENGTH}`,
      ),
    )
  }
}

/** Exact {x,y} point validated in the resolved coordinate space. */
function validatePoint(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  space: EditCoordinateSpace,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-pixel-coordinate',
        path,
        commandIndex,
        field,
        `expected a { x, y } ${field} point object`,
      ),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['x', 'y'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          field,
          `unknown field "${key}"`,
        ),
      )
    }
  }

  for (const axis of ['x', 'y'] as const) {
    const component = value[axis]
    const valid =
      space === 'image'
        ? typeof component === 'number' &&
          Number.isSafeInteger(component) &&
          component >= 0
        : isFiniteNumber(component) && component >= 0 && component <= 1

    if (!valid) {
      issues.push(
        issue(
          'invalid-pixel-coordinate',
          `${path}.${axis}`,
          commandIndex,
          field,
          space === 'image'
            ? `expected ${field}.${axis} to be a nonnegative safe-integer texel index`
            : `expected ${field}.${axis} to be a finite number in the inclusive 0..1 range`,
        ),
      )
    }
  }
}

function validateColor(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
  field = 'color',
): void {
  if (!Array.isArray(value) || value.length !== 4) {
    issues.push(
      issue(
        'invalid-color',
        path,
        commandIndex,
        field,
        'expected an [r, g, b, a] tuple',
        COLOR_REPAIR,
      ),
    )
    return
  }

  // Index explicitly so a sparse array hole is validated as undefined.
  for (let index = 0; index < value.length; index += 1) {
    const channel = value[index]
    if (
      !Number.isInteger(channel) ||
      (channel as number) < MIN_COLOR_CHANNEL ||
      (channel as number) > MAX_COLOR_CHANNEL
    ) {
      issues.push(
        issue(
          'invalid-color',
          `${path}[${index}]`,
          commandIndex,
          field,
          `expected color channel ${index} to be an integer in the ${MIN_COLOR_CHANNEL}-${MAX_COLOR_CHANNEL} range`,
          COLOR_REPAIR,
        ),
      )
    }
  }
}

function validatePosition(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'position',
        'expected a { x, y, z } position object',
        Array.isArray(value) ? POSITION_ARRAY_REPAIR : undefined,
      ),
    )
    return
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${axis}`,
          commandIndex,
          'position',
          `expected position.${axis} to be a finite number`,
        ),
      )
    }
  }
}

function validateScale(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'scale',
        'expected a { x, y, z } scale object',
      ),
    )
    return
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis]) || value[axis] <= 0) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${axis}`,
          commandIndex,
          'scale',
          `expected scale.${axis} to be a finite positive number`,
        ),
      )
    }
  }
}

function validateRotation(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'rotation',
        'expected a { x, y, z, w } rotation object',
      ),
    )
    return
  }

  let lengthSquared = 0
  for (const axis of ['x', 'y', 'z', 'w'] as const) {
    if (!isFiniteNumber(value[axis])) {
      const missingW =
        axis === 'w' &&
        !('w' in value) &&
        ['x', 'y', 'z'].every((component) =>
          isFiniteNumber(value[component]),
        )
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${axis}`,
          commandIndex,
          'rotation',
          `expected rotation.${axis} to be a finite number`,
          missingW ? ROTATION_MISSING_W_REPAIR : undefined,
        ),
      )
      return
    }
    lengthSquared += value[axis] * value[axis]
  }

  if (lengthSquared <= MIN_QUATERNION_LENGTH * MIN_QUATERNION_LENGTH) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'rotation',
        'expected a non-zero rotation quaternion',
      ),
    )
  }
}

function validateAddPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ADD_PART_FIELDS, path, commandIndex, issues)

  if (!('primitive' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.primitive`,
        commandIndex,
        'primitive',
        'missing primitive',
      ),
    )
  } else if (
    typeof command.primitive !== 'string' ||
    !(PRIMITIVE_KIND_VALUES as readonly string[]).includes(command.primitive)
  ) {
    issues.push(
      issue(
        'unknown-primitive',
        `${path}.primitive`,
        commandIndex,
        'primitive',
        `unknown primitive ${JSON.stringify(command.primitive)}; expected one of ${PRIMITIVE_KIND_VALUES.join(', ')}`,
      ),
    )
  }

  if (!('position' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.position`,
        commandIndex,
        'position',
        'missing position',
      ),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }

  if ('partId' in command) {
    validateStableId(
      command.partId,
      `${path}.partId`,
      commandIndex,
      'partId',
      issues,
    )
  }

  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }

  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }

  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if ('baseColor' in command) {
    validateColor(
      command.baseColor,
      `${path}.baseColor`,
      commandIndex,
      issues,
      'baseColor',
    )
  }

  if ('segments' in command) {
    const segmentsValid =
      typeof command.segments === 'number' &&
      (ROUND_PRIMITIVE_SEGMENT_VALUES as readonly number[]).includes(
        command.segments,
      )
    if (!segmentsValid) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be one of ${ROUND_PRIMITIVE_SEGMENT_VALUES.join(', ')}`,
        ),
      )
    } else if (
      typeof command.primitive === 'string' &&
      (PRIMITIVE_KIND_VALUES as readonly string[]).includes(
        command.primitive,
      ) &&
      !(ROUND_PRIMITIVE_KIND_VALUES as readonly string[]).includes(
        command.primitive,
      )
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `segments is only supported for ${ROUND_PRIMITIVE_KIND_VALUES.join(', ')} primitives`,
        ),
      )
    }
  }

  if ('smoothShading' in command) {
    if (typeof command.smoothShading !== 'boolean') {
      issues.push(
        issue(
          'invalid-smooth-shading',
          `${path}.smoothShading`,
          commandIndex,
          'smoothShading',
          'expected a boolean smoothShading value',
        ),
      )
    } else if (
      typeof command.primitive === 'string' &&
      (PRIMITIVE_KIND_VALUES as readonly string[]).includes(
        command.primitive,
      ) &&
      !(ROUND_PRIMITIVE_KIND_VALUES as readonly string[]).includes(
        command.primitive,
      )
    ) {
      issues.push(
        issue(
          'invalid-smooth-shading',
          `${path}.smoothShading`,
          commandIndex,
          'smoothShading',
          `smoothShading is only supported for ${ROUND_PRIMITIVE_KIND_VALUES.join(', ')} primitives`,
        ),
      )
    }
  }

  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }
}

function validateTransformPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, TRANSFORM_PART_FIELDS, path, commandIndex, issues)

  if (!('partId' in command)) {
    issues.push(
      issue('missing-field', `${path}.partId`, commandIndex, 'partId', 'missing partId'),
    )
  } else {
    validateStableId(command.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }

  let hasTransformField = false
  if ('position' in command) {
    hasTransformField = true
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  if ('rotation' in command) {
    hasTransformField = true
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    hasTransformField = true
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }

  if (!hasTransformField) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'transform',
        'expected at least one of position, rotation or scale',
      ),
    )
  }
}

function validateCreateGroup(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_GROUP_FIELDS, path, commandIndex, issues)

  if (!('groupId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.groupId`,
        commandIndex,
        'groupId',
        'missing groupId',
      ),
    )
  } else {
    validateStableId(
      command.groupId,
      `${path}.groupId`,
      commandIndex,
      'groupId',
      issues,
    )
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  if ('position' in command) {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
}

function validateReparentNode(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, REPARENT_NODE_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('parentGroupId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.parentGroupId`,
        commandIndex,
        'parentGroupId',
        'missing parentGroupId',
      ),
    )
  } else {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  if (
    'preserveMotion' in command &&
    typeof command.preserveMotion !== 'boolean'
  ) {
    issues.push(
      issue(
        'invalid-preserve-motion',
        `${path}.preserveMotion`,
        commandIndex,
        'preserveMotion',
        'expected a boolean preserveMotion value',
      ),
    )
  }
}

function validateTransformGroup(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, TRANSFORM_GROUP_FIELDS, path, commandIndex, issues)

  if (!('groupId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.groupId`,
        commandIndex,
        'groupId',
        'missing groupId',
      ),
    )
  } else {
    validateStableId(
      command.groupId,
      `${path}.groupId`,
      commandIndex,
      'groupId',
      issues,
    )
  }

  let hasTransformField = false
  if ('position' in command) {
    hasTransformField = true
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  if ('rotation' in command) {
    hasTransformField = true
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    hasTransformField = true
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }

  if (!hasTransformField) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'transform',
        'expected at least one of position, rotation or scale',
      ),
    )
  }
}

function validateSetWorldTransform(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    SET_WORLD_TRANSFORM_FIELDS,
    path,
    commandIndex,
    issues,
  )

  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('position' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.position`,
        commandIndex,
        'position',
        'missing position',
      ),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }

  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
}

/** Validate the shared axis/degrees/space fields of the rotate commands (N08). */
function validateRotateFields(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!('axis' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.axis`,
        commandIndex,
        'axis',
        'missing axis',
      ),
    )
  } else {
    const axis = command.axis
    const axisValid = isRecord(axis)
      && Number.isFinite(axis.x)
      && Number.isFinite(axis.y)
      && Number.isFinite(axis.z)
      && Math.hypot(axis.x as number, axis.y as number, axis.z as number) > 0
    if (!axisValid) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.axis`,
          commandIndex,
          'axis',
          'expected a finite non-zero axis vector',
        ),
      )
    }
  }

  if (!('degrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.degrees`,
        commandIndex,
        'degrees',
        'missing degrees',
      ),
    )
  } else if (typeof command.degrees !== 'number' || !Number.isFinite(command.degrees)) {
    issues.push(
      issue(
        'invalid-degrees',
        `${path}.degrees`,
        commandIndex,
        'degrees',
        'expected a finite number of degrees',
      ),
    )
  }

  if ('space' in command && command.space !== 'local' && command.space !== 'world') {
    issues.push(
      issue(
        'invalid-coordinate-space',
        `${path}.space`,
        commandIndex,
        'space',
        'expected space "local" or "world"',
      ),
    )
  }
}

function validateRotateGroup(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ROTATE_GROUP_FIELDS, path, commandIndex, issues)
  if (!('groupId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.groupId`,
        commandIndex,
        'groupId',
        'missing groupId',
      ),
    )
  } else {
    validateStableId(
      command.groupId,
      `${path}.groupId`,
      commandIndex,
      'groupId',
      issues,
    )
  }
  validateRotateFields(command, path, commandIndex, issues)
}

function validateRotateNode(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ROTATE_NODE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)
  validateRotateFields(command, path, commandIndex, issues)
}

function validateAlignAxis(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ALIGN_AXIS_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)
  for (const field of ['axis', 'target'] as const) {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
      continue
    }
    const value = command[field]
    const valid = isRecord(value)
      && Number.isFinite(value.x)
      && Number.isFinite(value.y)
      && Number.isFinite(value.z)
      && Math.hypot(value.x as number, value.y as number, value.z as number) > 0
    if (!valid) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected a finite non-zero ${field} vector`,
        ),
      )
    }
  }
}

function validateLookAt(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, LOOK_AT_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  const finiteAxis = (field: 'forward' | 'up' | 'worldUp'): boolean => {
    const value = command[field]
    const valid = isRecord(value)
      && Number.isFinite(value.x)
      && Number.isFinite(value.y)
      && Number.isFinite(value.z)
      && Math.hypot(value.x as number, value.y as number, value.z as number) > 0
    if (!valid) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected a finite non-zero ${field} vector`,
        ),
      )
    }
    return valid
  }

  let forwardValid = false
  if (!('forward' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.forward`,
        commandIndex,
        'forward',
        'missing forward',
      ),
    )
  } else {
    forwardValid = finiteAxis('forward')
  }

  let upValid = true
  if ('up' in command) {
    upValid = finiteAxis('up')
  }
  if (forwardValid && upValid && 'up' in command) {
    const forward = command.forward as Record<string, unknown>
    const up = command.up as Record<string, unknown>
    const forwardLength = Math.hypot(
      forward.x as number,
      forward.y as number,
      forward.z as number,
    )
    const upLength = Math.hypot(up.x as number, up.y as number, up.z as number)
    const dot =
      ((forward.x as number) * (up.x as number)
        + (forward.y as number) * (up.y as number)
        + (forward.z as number) * (up.z as number))
      / (forwardLength * upLength)
    if (Math.abs(dot) > 1e-6) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.up`,
          commandIndex,
          'up',
          'forward and up axes must be perpendicular',
        ),
      )
    }
  }
  if ('worldUp' in command) {
    finiteAxis('worldUp')
  }

  const hasTarget = 'target' in command
  const hasTargetNode = 'targetNodeId' in command
  if (hasTarget && hasTargetNode) {
    issues.push(
      issue(
        'invalid-target',
        `${path}.targetNodeId`,
        commandIndex,
        'targetNodeId',
        'target and targetNodeId are mutually exclusive; supply exactly one',
      ),
    )
  } else if (!hasTarget && !hasTargetNode) {
    issues.push(
      issue(
        'missing-field',
        `${path}.target`,
        commandIndex,
        'target',
        'missing target',
      ),
    )
  } else if (hasTarget) {
    const value = command.target
    const valid = isRecord(value)
      && Number.isFinite(value.x)
      && Number.isFinite(value.y)
      && Number.isFinite(value.z)
    if (!valid) {
      issues.push(
        issue(
          'invalid-target',
          `${path}.target`,
          commandIndex,
          'target',
          'expected a finite target point',
        ),
      )
    }
  } else {
    validateReferenceId(
      command.targetNodeId,
      `${path}.targetNodeId`,
      commandIndex,
      'targetNodeId',
      issues,
    )
  }
}

function validateOffsetAlongAxis(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    OFFSET_ALONG_AXIS_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.axis`,
        commandIndex,
        'axis',
        'missing axis',
      ),
    )
  } else {
    const axis = command.axis
    const valid = isRecord(axis)
      && Number.isFinite(axis.x)
      && Number.isFinite(axis.y)
      && Number.isFinite(axis.z)
      && Math.hypot(axis.x as number, axis.y as number, axis.z as number) > 0
    if (!valid) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.axis`,
          commandIndex,
          'axis',
          'expected a finite non-zero axis vector',
        ),
      )
    }
  }

  if (!('distance' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.distance`,
        commandIndex,
        'distance',
        'missing distance',
      ),
    )
  } else if (typeof command.distance !== 'number' || !Number.isFinite(command.distance)) {
    issues.push(
      issue(
        'invalid-distance',
        `${path}.distance`,
        commandIndex,
        'distance',
        'expected a finite signed distance',
      ),
    )
  }
}

function validateFitBetween(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, FIT_BETWEEN_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  const finiteVec3 = (
    field: 'axis' | 'from' | 'to',
    code: 'invalid-axis' | 'invalid-target',
  ): Record<string, unknown> | null => {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
      return null
    }
    const value = command[field]
    const valid = isRecord(value)
      && Number.isFinite(value.x)
      && Number.isFinite(value.y)
      && Number.isFinite(value.z)
    if (!valid) {
      issues.push(
        issue(
          code,
          `${path}.${field}`,
          commandIndex,
          field,
          `expected a finite ${field} vector`,
        ),
      )
      return null
    }
    return value
  }

  const axis = finiteVec3('axis', 'invalid-axis')
  if (axis !== null) {
    const length = Math.hypot(axis.x as number, axis.y as number, axis.z as number)
    if (!(length > 0)) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.axis`,
          commandIndex,
          'axis',
          'expected a finite non-zero axis vector',
        ),
      )
    } else {
      const components = [
        Math.abs((axis.x as number) / length),
        Math.abs((axis.y as number) / length),
        Math.abs((axis.z as number) / length),
      ]
      const sorted = [...components].sort((a, b) => b - a)
      if (sorted[1] > 1e-6) {
        issues.push(
          issue(
            'invalid-axis',
            `${path}.axis`,
            commandIndex,
            'axis',
            'fit-between axis must align with a canonical X, Y or Z axis',
          ),
        )
      }
    }
  }

  const from = finiteVec3('from', 'invalid-target')
  const to = finiteVec3('to', 'invalid-target')
  if (from !== null && to !== null) {
    const distance = Math.hypot(
      (to.x as number) - (from.x as number),
      (to.y as number) - (from.y as number),
      (to.z as number) - (from.z as number),
    )
    if (!(distance > 1e-12)) {
      issues.push(
        issue(
          'invalid-target',
          `${path}.to`,
          commandIndex,
          'to',
          'coincident endpoints: from and to must differ',
        ),
      )
    }
  }
}

function validateAttachToNode(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    ATTACH_TO_NODE_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)
  validateRequiredReferenceId(
    command,
    path,
    commandIndex,
    'parentGroupId',
    issues,
  )
  if ('offset' in command) {
    validatePosition(command.offset, `${path}.offset`, commandIndex, issues)
  }
  if (
    'preserveWorld' in command
    && typeof command.preserveWorld !== 'boolean'
  ) {
    issues.push(
      issue(
        'invalid-preserve-world',
        `${path}.preserveWorld`,
        commandIndex,
        'preserveWorld',
        'expected a boolean preserveWorld value',
      ),
    )
  }
}

function validatePlaceOnFace(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PLACE_ON_FACE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)
  validateFaceTarget(command, path, commandIndex, issues, (value) => {
    validateReferenceId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
  })

  if ('axis' in command) {
    const axis = command.axis
    const valid = isRecord(axis)
      && Number.isFinite(axis.x)
      && Number.isFinite(axis.y)
      && Number.isFinite(axis.z)
      && Math.hypot(axis.x as number, axis.y as number, axis.z as number) > 0
    if (!valid) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.axis`,
          commandIndex,
          'axis',
          'expected a finite non-zero axis vector',
        ),
      )
    }
  }

  if (
    'gap' in command
    && (typeof command.gap !== 'number'
      || !Number.isFinite(command.gap)
      || command.gap < 0)
  ) {
    issues.push(
      issue(
        'invalid-distance',
        `${path}.gap`,
        commandIndex,
        'gap',
        'expected a finite gap >= 0',
      ),
    )
  }
}

function validateDistributeAlongAxis(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    DISTRIBUTE_ALONG_AXIS_FIELDS,
    path,
    commandIndex,
    issues,
  )

  if (!('nodeIds' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.nodeIds`,
        commandIndex,
        'nodeIds',
        'missing nodeIds',
      ),
    )
  } else if (!Array.isArray(command.nodeIds)) {
    issues.push(
      issue(
        'invalid-node-ids',
        `${path}.nodeIds`,
        commandIndex,
        'nodeIds',
        'expected an array of stored node id strings',
      ),
    )
  } else {
    const nodeIds = command.nodeIds
    if (nodeIds.length < 2) {
      issues.push(
        issue(
          'invalid-node-ids',
          `${path}.nodeIds`,
          commandIndex,
          'nodeIds',
          'expected at least two node ids',
        ),
      )
    } else if (nodeIds.length > MAX_ALIGN_PARTS) {
      issues.push(
        issue(
          'invalid-node-ids',
          `${path}.nodeIds`,
          commandIndex,
          'nodeIds',
          `expected at most ${MAX_ALIGN_PARTS} node ids`,
        ),
      )
    }
    const seen = new Set<string>()
    nodeIds.forEach((nodeId, memberIndex) => {
      validateReferenceId(
        nodeId,
        `${path}.nodeIds[${memberIndex}]`,
        commandIndex,
        'nodeIds',
        issues,
      )
      if (typeof nodeId === 'string') {
        if (seen.has(nodeId)) {
          issues.push(
            issue(
              'invalid-node-ids',
              `${path}.nodeIds[${memberIndex}]`,
              commandIndex,
              'nodeIds',
              `duplicate node id "${nodeId}"`,
            ),
          )
        }
        seen.add(nodeId)
      }
    })
  }

  const finitePoint = (field: 'from' | 'to'): Record<string, unknown> | null => {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
      return null
    }
    const value = command[field]
    const valid = isRecord(value)
      && Number.isFinite(value.x)
      && Number.isFinite(value.y)
      && Number.isFinite(value.z)
    if (!valid) {
      issues.push(
        issue(
          'invalid-target',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected a finite ${field} point`,
        ),
      )
      return null
    }
    return value
  }
  const from = finitePoint('from')
  const to = finitePoint('to')
  if (from !== null && to !== null) {
    const distance = Math.hypot(
      (to.x as number) - (from.x as number),
      (to.y as number) - (from.y as number),
      (to.z as number) - (from.z as number),
    )
    if (!(distance > 1e-12)) {
      issues.push(
        issue(
          'invalid-target',
          `${path}.to`,
          commandIndex,
          'to',
          'coincident endpoints: from and to must differ',
        ),
      )
    }
  }
}

function validateRotateAroundPoint(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    ROTATE_AROUND_POINT_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.axis`,
        commandIndex,
        'axis',
        'missing axis',
      ),
    )
  } else {
    const axis = command.axis
    const valid = isRecord(axis)
      && Number.isFinite(axis.x)
      && Number.isFinite(axis.y)
      && Number.isFinite(axis.z)
      && Math.hypot(axis.x as number, axis.y as number, axis.z as number) > 0
    if (!valid) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.axis`,
          commandIndex,
          'axis',
          'expected a finite non-zero axis vector',
        ),
      )
    }
  }

  if (!('degrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.degrees`,
        commandIndex,
        'degrees',
        'missing degrees',
      ),
    )
  } else if (typeof command.degrees !== 'number' || !Number.isFinite(command.degrees)) {
    issues.push(
      issue(
        'invalid-degrees',
        `${path}.degrees`,
        commandIndex,
        'degrees',
        'expected a finite number of degrees',
      ),
    )
  }

  if (!('center' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.center`,
        commandIndex,
        'center',
        'missing center',
      ),
    )
  } else {
    const center = command.center
    const valid = isRecord(center)
      && Number.isFinite(center.x)
      && Number.isFinite(center.y)
      && Number.isFinite(center.z)
    if (!valid) {
      issues.push(
        issue(
          'invalid-target',
          `${path}.center`,
          commandIndex,
          'center',
          'expected a finite center point',
        ),
      )
    }
  }
}

function validateResizePart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, RESIZE_PART_FIELDS, path, commandIndex, issues)

  if (!('partId' in command)) {
    issues.push(
      issue('missing-field', `${path}.partId`, commandIndex, 'partId', 'missing partId'),
    )
  } else {
    validateStableId(command.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }

  if (!('factor' in command)) {
    issues.push(
      issue('missing-field', `${path}.factor`, commandIndex, 'factor', 'missing factor'),
    )
  } else if (
    !isFiniteNumber(command.factor) ||
    command.factor < MIN_RESIZE_FACTOR ||
    command.factor > MAX_RESIZE_FACTOR
  ) {
    issues.push(
      issue(
        'invalid-factor',
        `${path}.factor`,
        commandIndex,
        'factor',
        `expected a finite factor in the ${MIN_RESIZE_FACTOR}-${MAX_RESIZE_FACTOR} range`,
      ),
    )
  }
}

/** Validate one exact `{ partId, name }` face reference record (N02). */
function validateFaceRefValue(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-face-reference',
        path,
        commandIndex,
        'faceRef',
        'expected a { partId, name } face reference record',
      ),
    )
    return
  }
  for (const key of Object.keys(value)) {
    if (key !== 'partId' && key !== 'name') {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          key,
          `unknown faceRef field "${key}"`,
        ),
      )
    }
  }
  if (!('partId' in value)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.partId`,
        commandIndex,
        'faceRef.partId',
        'missing faceRef partId',
      ),
    )
  } else {
    validateReferenceId(
      value.partId,
      `${path}.partId`,
      commandIndex,
      'faceRef.partId',
      issues,
    )
  }
  if (!('name' in value)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.name`,
        commandIndex,
        'faceRef.name',
        'missing faceRef name',
      ),
    )
  } else if (
    typeof value.name !== 'string'
    || value.name.trim().length === 0
    || value.name.length > MAX_STABLE_ID_LENGTH
    || /\s/.test(value.name)
  ) {
    issues.push(
      issue(
        'invalid-id',
        `${path}.name`,
        commandIndex,
        'faceRef.name',
        'expected a nonblank primitive face suffix without whitespace',
      ),
    )
  }
}

/**
 * Validate the mutually exclusive face target shared by `fill-face` and
 * `make-face-paintable` (N02): exactly one of `faceId`/`faceRef`.
 */
function validateFaceTarget(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
  validateFaceId: (value: unknown) => void,
): void {
  const hasFaceId = 'faceId' in command
  const hasFaceRef = 'faceRef' in command
  if (hasFaceId && hasFaceRef) {
    issues.push(
      issue(
        'invalid-face-reference',
        `${path}.faceRef`,
        commandIndex,
        'faceRef',
        'faceId and faceRef are mutually exclusive; supply exactly one',
      ),
    )
    return
  }
  if (!hasFaceId && !hasFaceRef) {
    issues.push(
      issue(
        'missing-field',
        `${path}.faceId`,
        commandIndex,
        'faceId',
        'missing faceId',
      ),
    )
    return
  }
  if (hasFaceId) {
    validateFaceId(command.faceId)
  } else {
    validateFaceRefValue(command.faceRef, `${path}.faceRef`, commandIndex, issues)
  }
}

function validateFillFace(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, FILL_FACE_FIELDS, path, commandIndex, issues)

  validateFaceTarget(command, path, commandIndex, issues, (value) => {
    validateStableId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
  })

  if (!('color' in command)) {
    issues.push(
      issue('missing-field', `${path}.color`, commandIndex, 'color', 'missing color'),
    )
  } else {
    validateColor(command.color, `${path}.color`, commandIndex, issues)
  }
}

const ASSET_SOCKET_ROLE_VALUES: readonly string[] = [
  'mount',
  'ground-contact',
  'hitch',
  'placement',
]

function validateCreateSocket(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_SOCKET_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'parentGroupId', issues)

  if (!('groupId' in command)) {
    issues.push(
      issue('missing-field', `${path}.groupId`, commandIndex, 'groupId', 'missing groupId'),
    )
  } else {
    validateStableId(command.groupId, `${path}.groupId`, commandIndex, 'groupId', issues)
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if (!('role' in command)) {
    issues.push(
      issue('missing-field', `${path}.role`, commandIndex, 'role', 'missing role'),
    )
  } else if (
    typeof command.role !== 'string' ||
    !ASSET_SOCKET_ROLE_VALUES.includes(command.role)
  ) {
    issues.push(
      issue(
        'invalid-role',
        `${path}.role`,
        commandIndex,
        'role',
        `role must be one of ${ASSET_SOCKET_ROLE_VALUES.join(', ')}`,
      ),
    )
  }

  if (!('position' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.position`,
        commandIndex,
        'position',
        'missing position',
      ),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }

  if (!('rotation' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.rotation`,
        commandIndex,
        'rotation',
        'missing rotation',
      ),
    )
  } else {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }

  if ('spanM' in command) {
    const span = command.spanM
    if (typeof span !== 'number' || !Number.isFinite(span) || span <= 0) {
      issues.push(
        issue(
          'invalid-span',
          `${path}.spanM`,
          commandIndex,
          'spanM',
          'spanM must be a finite number > 0',
        ),
      )
    }
  }
}

function validateSnapSockets(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SNAP_SOCKETS_FIELDS, path, commandIndex, issues)
  for (const field of [
    'movingRootId',
    'movingSocketId',
    'targetSocketId',
  ] as const) {
    validateRequiredReferenceId(command, path, commandIndex, field, issues)
  }
  if (!('fitRevision' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.fitRevision`,
        commandIndex,
        'fitRevision',
        'missing fitRevision',
      ),
    )
  } else if (!isRevision(command.fitRevision)) {
    issues.push(
      issue(
        'invalid-preview-revision',
        `${path}.fitRevision`,
        commandIndex,
        'fitRevision',
        'expected a nonnegative safe integer fitRevision',
      ),
    )
  }
  if ('rollDegrees' in command) {
    if (!isFiniteNumber(command.rollDegrees)) {
      issues.push(
        issue(
          'invalid-roll',
          `${path}.rollDegrees`,
          commandIndex,
          'rollDegrees',
          'rollDegrees must be a finite number',
        ),
      )
    }
  }
  if ('offset' in command) {
    const offset = command.offset
    if (
      !isRecord(offset) ||
      !isFiniteNumber(offset.x) ||
      !isFiniteNumber(offset.y) ||
      !isFiniteNumber(offset.z)
    ) {
      issues.push(
        issue(
          'invalid-offset',
          `${path}.offset`,
          commandIndex,
          'offset',
          'offset must be a finite { x, y, z } vector',
        ),
      )
    }
  }
}

function validateSaveCamera(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SAVE_CAMERA_FIELDS, path, commandIndex, issues)

  if (!('cameraId' in command)) {
    issues.push(
      issue('missing-field', `${path}.cameraId`, commandIndex, 'cameraId', 'missing cameraId'),
    )
  } else {
    validateStableId(command.cameraId, `${path}.cameraId`, commandIndex, 'cameraId', issues)
  }

  let remove = false
  if ('remove' in command) {
    if (typeof command.remove !== 'boolean') {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.remove`,
          commandIndex,
          'remove',
          'expected a boolean remove value',
        ),
      )
    } else {
      remove = command.remove
    }
  }
  if ('replace' in command && typeof command.replace !== 'boolean') {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.replace`,
        commandIndex,
        'replace',
        'expected a boolean replace value',
      ),
    )
  }
  if (remove && command.replace === true) {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.remove`,
        commandIndex,
        'remove',
        'remove and replace are mutually exclusive',
      ),
    )
  }
  const bindingFields = [
    'attachmentNodeId',
    'attachmentOffset',
    'attachmentSpace',
    'attachmentRotation',
    'aimNodeId',
    'aimOffset',
    'aimSpace',
    'aimRollDegrees',
  ] as const
  if (remove) {
    for (const field of [
      'name',
      'position',
      'target',
      'up',
      'projection',
      'fovDegrees',
      'orthoHeight',
      'locked',
      'shift',
      'near',
      'far',
      ...bindingFields,
    ] as const) {
      if (field in command) {
        issues.push(
          issue(
            'invalid-transform',
            `${path}.${field}`,
            commandIndex,
            field,
            `${field} must be omitted when remove is true`,
          ),
        )
      }
    }
    return
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  for (const field of ['position', 'target'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else {
      validatePosition(command[field], `${path}.${field}`, commandIndex, issues)
    }
  }

  const finiteVec = (field: string): { x: number; y: number; z: number } | null => {
    const value = command[field]
    return isRecord(value) &&
      isFiniteNumber(value.x) &&
      isFiniteNumber(value.y) &&
      isFiniteNumber(value.z)
      ? { x: value.x as number, y: value.y as number, z: value.z as number }
      : null
  }

  const position = finiteVec('position')
  const target = finiteVec('target')
  let up: { x: number; y: number; z: number } | null = null
  if ('up' in command) {
    up = finiteVec('up')
    if (up === null) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.up`,
          commandIndex,
          'up',
          'expected a finite { x, y, z } up vector',
        ),
      )
    }
  }

  if (position !== null && target !== null) {
    const viewX = target.x - position.x
    const viewY = target.y - position.y
    const viewZ = target.z - position.z
    const distance = Math.hypot(viewX, viewY, viewZ)
    if (!(distance > 1e-12)) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.target`,
          commandIndex,
          'target',
          'target must differ from position',
        ),
      )
    } else if (up !== null) {
      const upLength = Math.hypot(up.x, up.y, up.z)
      if (!(upLength > 1e-12)) {
        issues.push(
          issue(
            'invalid-transform',
            `${path}.up`,
            commandIndex,
            'up',
            'up must be nonzero',
          ),
        )
      } else {
        const crossX = (viewY / distance) * up.z - (viewZ / distance) * up.y
        const crossY = (viewZ / distance) * up.x - (viewX / distance) * up.z
        const crossZ = (viewX / distance) * up.y - (viewY / distance) * up.x
        if (Math.hypot(crossX, crossY, crossZ) / upLength <= 1e-9) {
          issues.push(
            issue(
              'invalid-transform',
              `${path}.up`,
              commandIndex,
              'up',
              'up must not be parallel to the view direction',
            ),
          )
        }
      }
    }
  }

  let projection: string | undefined
  if ('projection' in command) {
    if (command.projection !== 'perspective' && command.projection !== 'orthographic') {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.projection`,
          commandIndex,
          'projection',
          "projection must be 'perspective' or 'orthographic'",
        ),
      )
    } else {
      projection = command.projection
    }
  }
  let fovValid = true
  if ('fovDegrees' in command) {
    const fov = command.fovDegrees
    fovValid =
      typeof fov === 'number' && Number.isFinite(fov) && fov > 0 && fov < 180
    if (!fovValid) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.fovDegrees`,
          commandIndex,
          'fovDegrees',
          'fovDegrees must be a finite number > 0 and < 180',
        ),
      )
    }
  }
  let orthoValid = true
  if ('orthoHeight' in command) {
    const height = command.orthoHeight
    orthoValid =
      typeof height === 'number' && Number.isFinite(height) && height > 0
    if (!orthoValid) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.orthoHeight`,
          commandIndex,
          'orthoHeight',
          'orthoHeight must be a finite number > 0',
        ),
      )
    }
  }
  if (fovValid && orthoValid) {
    const effective =
      projection ?? ('orthoHeight' in command ? 'orthographic' : 'perspective')
    if ('fovDegrees' in command && effective === 'orthographic') {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.fovDegrees`,
          commandIndex,
          'fovDegrees',
          'fovDegrees is incompatible with orthographic projection',
        ),
      )
    }
    if ('orthoHeight' in command && effective === 'perspective') {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.orthoHeight`,
          commandIndex,
          'orthoHeight',
          'orthoHeight is incompatible with perspective projection',
        ),
      )
    }
  }
  if ('locked' in command && typeof command.locked !== 'boolean') {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.locked`,
        commandIndex,
        'locked',
        'locked must be a boolean',
      ),
    )
  }
  if ('shift' in command) {
    const shift = command.shift
    if (
      !isRecord(shift) ||
      !isFiniteNumber(shift.x) ||
      !isFiniteNumber(shift.y) ||
      Object.keys(shift).some((key) => key !== 'x' && key !== 'y')
    ) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.shift`,
          commandIndex,
          'shift',
          'shift must be a finite { x, y } normalized shift',
        ),
      )
    }
  }
  let nearValid = true
  if ('near' in command) {
    const near = command.near
    nearValid =
      typeof near === 'number' && Number.isFinite(near) && near > 0
    if (!nearValid) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.near`,
          commandIndex,
          'near',
          'near must be a finite number > 0',
        ),
      )
    }
  }
  let farValid = true
  if ('far' in command) {
    const far = command.far
    farValid = typeof far === 'number' && Number.isFinite(far) && far > 0
    if (!farValid) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.far`,
          commandIndex,
          'far',
          'far must be a finite number > 0',
        ),
      )
    }
  }
  if (('near' in command) !== ('far' in command)) {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.${'near' in command ? 'far' : 'near'}`,
        commandIndex,
        'near' in command ? 'far' : 'near',
        'near and far must be supplied together',
      ),
    )
  } else if (
    nearValid &&
    farValid &&
    typeof command.near === 'number' &&
    typeof command.far === 'number' &&
    !(command.far > command.near)
  ) {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.far`,
        commandIndex,
        'far',
        'far must be greater than near',
      ),
    )
  }

  const validateBindingNode = (
    prefix: 'attachment' | 'aim',
  ): void => {
    const nodeField = `${prefix}NodeId`
    const offsetField = `${prefix}Offset`
    const spaceField = `${prefix}Space`
    const hasNode = nodeField in command
    const hasOffset = offsetField in command
    if (hasNode && !hasOffset) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${offsetField}`,
          commandIndex,
          offsetField,
          `${offsetField} is required with ${nodeField}`,
        ),
      )
    }
    if (!hasNode && hasOffset) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${nodeField}`,
          commandIndex,
          nodeField,
          `${nodeField} is required with ${offsetField}`,
        ),
      )
    }
    if (hasNode) {
      const nodeId = command[nodeField]
      if (
        typeof nodeId !== 'string' ||
        nodeId.trim().length === 0 ||
        nodeId.length > 128 ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(nodeId)
      ) {
        issues.push(
          issue(
            'invalid-transform',
            `${path}.${nodeField}`,
            commandIndex,
            nodeField,
            `${nodeField} must be a nonblank stable node id`,
          ),
        )
      }
    }
    if (hasOffset) {
      validateStrictVec3(
        command[offsetField],
        `${path}.${offsetField}`,
        commandIndex,
        offsetField,
        issues,
      )
    }
    if (spaceField in command) {
      if (!hasNode) {
        issues.push(
          issue(
            'invalid-transform',
            `${path}.${spaceField}`,
            commandIndex,
            spaceField,
            `${spaceField} requires ${nodeField}`,
          ),
        )
      }
      if (command[spaceField] !== 'local' && command[spaceField] !== 'world') {
        issues.push(
          issue(
            'invalid-transform',
            `${path}.${spaceField}`,
            commandIndex,
            spaceField,
            `${spaceField} must be 'local' or 'world'`,
          ),
        )
      }
    }
  }
  validateBindingNode('attachment')
  validateBindingNode('aim')
  if ('attachmentRotation' in command) {
    if (!('attachmentNodeId' in command)) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.attachmentRotation`,
          commandIndex,
          'attachmentRotation',
          'attachmentRotation requires attachmentNodeId',
        ),
      )
    }
    const rotation = command.attachmentRotation
    if (
      !isRecord(rotation) ||
      !isFiniteNumber(rotation.x) ||
      !isFiniteNumber(rotation.y) ||
      !isFiniteNumber(rotation.z) ||
      !isFiniteNumber(rotation.w) ||
      Object.keys(rotation).some(
        (key) => key !== 'x' && key !== 'y' && key !== 'z' && key !== 'w',
      ) ||
      !(Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w) > 1e-12)
    ) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.attachmentRotation`,
          commandIndex,
          'attachmentRotation',
          'attachmentRotation must be a finite nonzero quaternion',
        ),
      )
    }
  }
  if ('aimRollDegrees' in command) {
    if (!('aimNodeId' in command)) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.aimRollDegrees`,
          commandIndex,
          'aimRollDegrees',
          'aimRollDegrees requires aimNodeId',
        ),
      )
    }
    if (!isFiniteNumber(command.aimRollDegrees)) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.aimRollDegrees`,
          commandIndex,
          'aimRollDegrees',
          'aimRollDegrees must be a finite number',
        ),
      )
    }
  }
}

const CAMERA_KEY_FIELDS = [
  'frame',
  'eye',
  'rotation',
  'focus',
  'fovDegrees',
  'orthoHeight',
  'shift',
  'hold',
  'easing',
] as const

function validateCameraKeyFields(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
  checkKnownFields = true,
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'keys',
        'expected a camera key object',
      ),
    )
    return
  }
  if (checkKnownFields) {
    validateKnownFields(value, CAMERA_KEY_FIELDS, path, commandIndex, issues)
  }
  if (!('frame' in value)) {
    issues.push(
      issue('missing-field', `${path}.frame`, commandIndex, 'frame', 'missing frame'),
    )
  } else {
    validateFrameValue(value.frame, `${path}.frame`, commandIndex, 'frame', false, issues)
  }
  if (!('eye' in value)) {
    issues.push(
      issue('missing-field', `${path}.eye`, commandIndex, 'eye', 'missing eye'),
    )
  } else {
    validateStrictVec3(value.eye, `${path}.eye`, commandIndex, 'eye', issues)
  }
  if (!('rotation' in value)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.rotation`,
        commandIndex,
        'rotation',
        'missing rotation',
      ),
    )
  } else {
    validateStrictQuaternion(
      value.rotation,
      `${path}.rotation`,
      commandIndex,
      'rotation',
      issues,
    )
  }
  if (!('focus' in value)) {
    issues.push(
      issue('missing-field', `${path}.focus`, commandIndex, 'focus', 'missing focus'),
    )
  } else if (!isFiniteNumber(value.focus) || (value.focus as number) <= 0) {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.focus`,
        commandIndex,
        'focus',
        'focus must be a finite number > 0',
      ),
    )
  }
  let hasLens = false
  if ('fovDegrees' in value) {
    hasLens = true
    const fov = value.fovDegrees
    if (
      typeof fov !== 'number' ||
      !Number.isFinite(fov) ||
      fov <= 0 ||
      fov >= 180
    ) {
      issues.push(
        issue(
          'invalid-lens',
          `${path}.fovDegrees`,
          commandIndex,
          'fovDegrees',
          'fovDegrees must be a finite number > 0 and < 180',
        ),
      )
    }
  }
  if ('orthoHeight' in value) {
    hasLens = true
    const height = value.orthoHeight
    if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
      issues.push(
        issue(
          'invalid-lens',
          `${path}.orthoHeight`,
          commandIndex,
          'orthoHeight',
          'orthoHeight must be a finite number > 0',
        ),
      )
    }
  }
  if ('fovDegrees' in value && 'orthoHeight' in value) {
    issues.push(
      issue(
        'invalid-lens',
        `${path}.orthoHeight`,
        commandIndex,
        'orthoHeight',
        'fovDegrees and orthoHeight are mutually exclusive camera lenses',
      ),
    )
  }
  if (!hasLens) {
    issues.push(
      issue(
        'invalid-lens',
        `${path}.fovDegrees`,
        commandIndex,
        'fovDegrees',
        'camera key requires fovDegrees (perspective) or orthoHeight (orthographic)',
      ),
    )
  }
  if ('shift' in value) {
    const shift = value.shift
    if (
      !isRecord(shift) ||
      !isFiniteNumber(shift.x) ||
      !isFiniteNumber(shift.y) ||
      Object.keys(shift).some((key) => key !== 'x' && key !== 'y')
    ) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.shift`,
          commandIndex,
          'shift',
          'shift must be a finite { x, y } normalized shift',
        ),
      )
    }
  }
  if ('hold' in value) {
    const hold = value.hold
    if (typeof hold !== 'number' || !Number.isFinite(hold) || hold < 0) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.hold`,
          commandIndex,
          'hold',
          'hold must be a finite number >= 0',
        ),
      )
    }
  }
  if ('easing' in value && value.easing !== 'linear' && value.easing !== 'eased') {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.easing`,
        commandIndex,
        'easing',
        "easing must be 'linear' or 'eased'",
      ),
    )
  }
}

function validateCameraCoordinateSpace(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (
    'coordinateSpace' in command &&
    command.coordinateSpace !== 'world' &&
    command.coordinateSpace !== 'binding'
  ) {
    issues.push(
      issue(
        'invalid-coordinate-space',
        `${path}.coordinateSpace`,
        commandIndex,
        'coordinateSpace',
        "coordinateSpace must be 'world' or 'binding'",
      ),
    )
  }
}

function validateSetCameraKey(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_CAMERA_KEY_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'cameraId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  validateCameraCoordinateSpace(command, path, commandIndex, issues)
  validateCameraKeyFields(command, path, commandIndex, issues, false)
}

function validateReplaceCameraKeys(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    REPLACE_CAMERA_KEYS_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'cameraId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  validateCameraCoordinateSpace(command, path, commandIndex, issues)
  for (const field of ['startFrame', 'endFrame'] as const) {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
    } else {
      validateFrameValue(command[field], `${path}.${field}`, commandIndex, field, false, issues)
    }
  }
  if (!('keys' in command)) {
    issues.push(
      issue('missing-field', `${path}.keys`, commandIndex, 'keys', 'missing keys'),
    )
    return
  }
  const keys = command.keys
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > MAX_CAMERA_KEYS_PER_COMMAND
  ) {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.keys`,
        commandIndex,
        'keys',
        `keys must hold 1-${MAX_CAMERA_KEYS_PER_COMMAND} camera key objects`,
      ),
    )
    return
  }
  keys.forEach((key, keyIndex) => {
    validateCameraKeyFields(
      key,
      `${path}.keys[${keyIndex}]`,
      commandIndex,
      issues,
    )
  })
}

function validateMoveCameraKey(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, MOVE_CAMERA_KEY_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'cameraId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  for (const field of ['fromFrame', 'toFrame'] as const) {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
    } else {
      validateFrameValue(command[field], `${path}.${field}`, commandIndex, field, false, issues)
    }
  }
}

function validateDeleteCameraKey(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DELETE_CAMERA_KEY_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'cameraId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  if (!('frame' in command)) {
    issues.push(
      issue('missing-field', `${path}.frame`, commandIndex, 'frame', 'missing frame'),
    )
  } else {
    validateFrameValue(command.frame, `${path}.frame`, commandIndex, 'frame', false, issues)
  }
}

function validateBindCamera(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, BIND_CAMERA_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'cameraId', issues)
  const hasAttachment = 'attachmentNodeId' in command
  const hasAim = 'aimNodeId' in command
  if (!hasAttachment && !hasAim) {
    issues.push(
      issue(
        'missing-field',
        `${path}.attachmentNodeId`,
        commandIndex,
        'attachmentNodeId',
        'bind-camera requires attachmentNodeId or aimNodeId',
      ),
    )
  }
  const validateNode = (
    nodeField: 'attachmentNodeId' | 'aimNodeId',
    offsetField: 'attachmentOffset' | 'aimOffset',
    spaceField: 'attachmentSpace' | 'aimSpace',
    rollField?: 'aimRollDegrees',
  ): void => {
    const hasNode = nodeField in command
    if (hasNode) {
      validateReferenceId(command[nodeField], `${path}.${nodeField}`, commandIndex, nodeField, issues)
    }
    const nodeOnly: string[] = [offsetField, spaceField]
    if (rollField !== undefined) nodeOnly.push(rollField)
    if (!hasNode) {
      for (const field of nodeOnly) {
        if (field in command) {
          issues.push(
            issue(
              'invalid-transform',
              `${path}.${field}`,
              commandIndex,
              field,
              `${field} requires ${nodeField}`,
            ),
          )
        }
      }
      return
    }
    if (offsetField in command) {
      validateStrictVec3(command[offsetField], `${path}.${offsetField}`, commandIndex, offsetField, issues)
    }
    if (spaceField in command && command[spaceField] !== 'local' && command[spaceField] !== 'world') {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${spaceField}`,
          commandIndex,
          spaceField,
          `${spaceField} must be 'local' or 'world'`,
        ),
      )
    }
    if (rollField !== undefined && rollField in command && !isFiniteNumber(command[rollField])) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${rollField}`,
          commandIndex,
          rollField,
          `${rollField} must be a finite number`,
        ),
      )
    }
  }
  validateNode('attachmentNodeId', 'attachmentOffset', 'attachmentSpace')
  validateNode('aimNodeId', 'aimOffset', 'aimSpace', 'aimRollDegrees')
  if ('clipId' in command) {
    validateReferenceId(command.clipId, `${path}.clipId`, commandIndex, 'clipId', issues)
  }
  if ('frame' in command) {
    validateFrameValue(command.frame, `${path}.frame`, commandIndex, 'frame', false, issues)
  }
}

function validateDetachCamera(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DETACH_CAMERA_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'cameraId', issues)
  if ('clipId' in command) {
    validateReferenceId(command.clipId, `${path}.clipId`, commandIndex, 'clipId', issues)
  }
  if ('frame' in command) {
    validateFrameValue(command.frame, `${path}.frame`, commandIndex, 'frame', false, issues)
  }
}

function validateSetPresentation(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_PRESENTATION_FIELDS, path, commandIndex, issues)
  let present = false
  if ('background' in command) {
    present = true
    const background = command.background
    const valid =
      background === null ||
      background === 'transparent' ||
      (Array.isArray(background) &&
        background.length === 3 &&
        background.every(
          (channel) =>
            Number.isSafeInteger(channel) && channel >= 0 && channel <= 255,
        ))
    if (!valid) {
      issues.push(
        issue(
          'invalid-presentation',
          `${path}.background`,
          commandIndex,
          'background',
          "background must be 'transparent', an [r, g, b] array of integers 0-255, or null",
        ),
      )
    }
  }
  for (const field of ['ditheredLighting', 'antialias', 'outlines', 'glow'] as const) {
    if (field in command) {
      present = true
      if (command[field] !== null && typeof command[field] !== 'boolean') {
        issues.push(
          issue(
            'invalid-presentation',
            `${path}.${field}`,
            commandIndex,
            field,
            'expected a boolean or null',
          ),
        )
      }
    }
  }
  const validateLightField = (
    field: 'ambient' | 'directional',
    withDirection: boolean,
  ): void => {
    if (!(field in command)) return
    present = true
    const light = command[field]
    if (light === null) return
    const failLight = (suffix: string, message: string): void => {
      issues.push(
        issue(
          'invalid-presentation',
          `${path}.${field}${suffix}`,
          commandIndex,
          field,
          message,
        ),
      )
    }
    if (!isRecord(light)) {
      failLight('', `expected a ${field} light object or null`)
      return
    }
    const color = light.color
    if (
      !Array.isArray(color) ||
      color.length !== 3 ||
      color.some(
        (channel: unknown) =>
          typeof channel !== 'number' ||
          !Number.isSafeInteger(channel) ||
          channel < 0 ||
          channel > 255,
      )
    ) {
      failLight('.color', 'expected an [r, g, b] array of integers 0-255')
    }
    if (
      typeof light.intensity !== 'number' ||
      !Number.isFinite(light.intensity) ||
      light.intensity < 0
    ) {
      failLight('.intensity', 'expected a finite nonnegative intensity')
    }
    if (withDirection) {
      const direction = light.direction
      const valid =
        isRecord(direction) &&
        typeof direction.x === 'number' &&
        Number.isFinite(direction.x) &&
        typeof direction.y === 'number' &&
        Number.isFinite(direction.y) &&
        typeof direction.z === 'number' &&
        Number.isFinite(direction.z) &&
        Math.hypot(direction.x, direction.y, direction.z) > 0
      if (!valid) {
        failLight('.direction', 'expected a finite nonzero direction vector')
      }
    }
  }
  validateLightField('ambient', false)
  validateLightField('directional', true)
  if ('grain' in command) {
    present = true
    const grain = command.grain
    if (grain !== null) {
      const failGrain = (suffix: string, message: string): void => {
        issues.push(
          issue(
            'invalid-presentation',
            `${path}.grain${suffix}`,
            commandIndex,
            'grain',
            message,
          ),
        )
      }
      if (!isRecord(grain)) {
        failGrain('', 'expected a complete grain object {cellPx, strength, bands} or null')
      } else {
        for (const key of Object.keys(grain)) {
          if (!['cellPx', 'strength', 'bands'].includes(key)) {
            failGrain('', `unknown field "${key}" on grain`)
          }
        }
        if (
          typeof grain.cellPx !== 'number' ||
          !Number.isFinite(grain.cellPx) ||
          grain.cellPx < 1 ||
          grain.cellPx > 6
        ) {
          failGrain('.cellPx', 'expected a finite grain cell size in [1, 6]')
        }
        if (
          typeof grain.strength !== 'number' ||
          !Number.isFinite(grain.strength) ||
          grain.strength < 0 ||
          grain.strength > 1
        ) {
          failGrain('.strength', 'expected a finite grain strength in [0, 1]')
        }
        if (
          typeof grain.bands !== 'number' ||
          !Number.isSafeInteger(grain.bands) ||
          grain.bands < 2 ||
          grain.bands > 16
        ) {
          failGrain('.bands', 'expected an integer grain band count in [2, 16]')
        }
      }
    }
  }
  if ('directionSpace' in command) {
    present = true
    const directionSpace = command.directionSpace
    if (
      directionSpace !== null &&
      directionSpace !== 'world' &&
      directionSpace !== 'camera'
    ) {
      issues.push(
        issue(
          'invalid-presentation',
          `${path}.directionSpace`,
          commandIndex,
          'directionSpace',
          "expected 'world', 'camera', or null",
        ),
      )
    }
  }
  if ('pointLights' in command) {
    present = true
    const lights = command.pointLights
    if (lights !== null && !Array.isArray(lights)) {
      issues.push(
        issue(
          'invalid-point-lights',
          `${path}.pointLights`,
          commandIndex,
          'pointLights',
          'expected an array of point light records or null',
        ),
      )
    } else if (Array.isArray(lights)) {
      if (lights.length > MAX_POINT_LIGHTS) {
        issues.push(
          issue(
            'invalid-point-lights',
            `${path}.pointLights`,
            commandIndex,
            'pointLights',
            `expected at most ${MAX_POINT_LIGHTS} point lights`,
          ),
        )
      }
      const lightIds = new Set<string>()
      lights.forEach((light: unknown, lightIndex: number) => {
        const lightPath = `${path}.pointLights[${lightIndex}]`
        const failLight = (suffix: string, message: string): void => {
          issues.push(
            issue(
              'invalid-point-lights',
              `${lightPath}${suffix}`,
              commandIndex,
              `pointLights[${lightIndex}]${suffix}`,
              message,
            ),
          )
        }
        if (!isRecord(light)) {
          failLight('', 'expected a point light object')
          return
        }
        for (const key of Object.keys(light)) {
          if (!['id', 'color', 'position', 'intensity', 'range'].includes(key)) {
            failLight('', `unknown field "${key}" on point light`)
          }
        }
        if (typeof light.id !== 'string' || light.id.length === 0) {
          failLight('.id', 'expected a non-empty point light id')
        } else if (lightIds.has(light.id)) {
          failLight('.id', `duplicate point light id "${light.id}"`)
        } else {
          lightIds.add(light.id)
        }
        const color = light.color
        if (
          !Array.isArray(color) ||
          color.length !== 3 ||
          color.some(
            (channel: unknown) =>
              typeof channel !== 'number' ||
              !Number.isSafeInteger(channel) ||
              channel < 0 ||
              channel > 255,
          )
        ) {
          failLight('.color', 'expected an [r, g, b] array of integers 0-255')
        }
        const position = light.position
        if (
          !isRecord(position) ||
          !(['x', 'y', 'z'] as const).every(
            (axis) =>
              typeof position[axis] === 'number' &&
              Number.isFinite(position[axis]),
          )
        ) {
          failLight('.position', 'expected a finite { x, y, z } position')
        }
        if (
          typeof light.intensity !== 'number' ||
          !Number.isFinite(light.intensity) ||
          light.intensity < 0
        ) {
          failLight('.intensity', 'expected a finite nonnegative intensity')
        }
        if (
          typeof light.range !== 'number' ||
          !Number.isFinite(light.range) ||
          light.range <= 0
        ) {
          failLight('.range', 'expected a finite positive range')
        }
      })
    }
  }
  if ('defaultCameraId' in command) {
    present = true
    const defaultCameraId = command.defaultCameraId
    if (
      defaultCameraId !== null &&
      (typeof defaultCameraId !== 'string' || defaultCameraId.trim().length === 0)
    ) {
      issues.push(
        issue(
          'invalid-presentation',
          `${path}.defaultCameraId`,
          commandIndex,
          'defaultCameraId',
          'expected a nonblank camera id string or null',
        ),
      )
    }
  }
  if ('outputCameraId' in command) {
    present = true
    const outputCameraId = command.outputCameraId
    if (
      outputCameraId !== null &&
      (typeof outputCameraId !== 'string' || outputCameraId.trim().length === 0)
    ) {
      issues.push(
        issue(
          'invalid-presentation',
          `${path}.outputCameraId`,
          commandIndex,
          'outputCameraId',
          'expected a nonblank camera id string or null',
        ),
      )
    }
  }
  if (!present) {
    issues.push(
      issue(
        'invalid-presentation',
        path,
        commandIndex,
        'background',
        'set-presentation requires at least one of background, ditheredLighting, antialias, outlines, glow, ambient, directional, grain, directionSpace, pointLights, defaultCameraId, outputCameraId',
      ),
    )
  }
}

function validateSetAssetProfile(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_ASSET_PROFILE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'rootGroupId', issues)
  // Delegate the profile shape (assetId grammar, family/label bounds,
  // units/up, axis distinctness, origin) to the shared document-boundary
  // validator so wire and load checks can never drift.
  const candidate = {
    version: 1,
    assetId: command.assetId,
    family: command.family,
    units: command.units,
    up: command.up,
    forward: command.forward,
    right: command.right,
    origin: command.origin,
  }
  for (const validationIssue of validateAssetProfile(candidate, path)) {
    const field = validationIssue.path.slice(path.length).split('.')[1]?.split('[')[0] ?? 'assetProfile'
    issues.push(
      issue(
        'invalid-asset-profile',
        validationIssue.path,
        commandIndex,
        field,
        validationIssue.message,
      ),
    )
  }
}

function validateSetMetadata(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_METADATA_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('extras' in command)) {
    issues.push(
      issue(
        'invalid-metadata',
        `${path}.extras`,
        commandIndex,
        'extras',
        'expected an extras record or null',
      ),
    )
    return
  }
  if (command.extras === null) {
    return
  }
  for (const validationIssue of validateExtrasRecord(
    command.extras,
    `${path}.extras`,
  )) {
    issues.push(
      issue(
        'invalid-metadata',
        validationIssue.path,
        commandIndex,
        'extras',
        validationIssue.message,
      ),
    )
  }
  if (
    typeof command.extras === 'object' &&
    command.extras !== null &&
    !Array.isArray(command.extras)
  ) {
    for (const key of Object.keys(command.extras)) {
      if (key.startsWith('_')) {
        issues.push(
          issue(
            'invalid-metadata',
            `${path}.extras.${key}`,
            commandIndex,
            'extras',
            `top-level extras key "${key}" is reserved`,
          ),
        )
      }
    }
  }
}

function validateSetPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_PART_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  let hasEditableField = false
  if ('name' in command) {
    hasEditableField = true
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    hasEditableField = true
    validateColor(
      command.baseColor,
      `${path}.baseColor`,
      commandIndex,
      issues,
      'baseColor',
    )
  }

  if (!hasEditableField) {
    issues.push(
      issue(
        'invalid-part-update',
        `${path}.type`,
        commandIndex,
        'type',
        'expected at least one of name or baseColor',
      ),
    )
  }
}

/**
 * Validate one bounded bulk part scope (shared shape of `bulk-edit-parts`
 * and `bulk-edit-preview`). Emits `invalid-part-scope` issues with exact
 * nested paths; document existence is a planner concern.
 */
function validateBulkPartScope(
  scope: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(scope)) {
    issues.push(
      issue(
        'invalid-part-scope',
        path,
        commandIndex,
        'scope',
        'expected a part scope object',
      ),
    )
    return
  }
  for (const field of Object.keys(scope)) {
    if (!(BULK_PART_SCOPE_FIELDS as readonly string[]).includes(field)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${field}`,
          commandIndex,
          'scope',
          `unknown scope field "${field}"`,
        ),
      )
    }
  }

  const hasPartIds = 'partIds' in scope
  const hasGroupId = 'groupId' in scope
  if (hasPartIds === hasGroupId) {
    issues.push(
      issue(
        'invalid-part-scope',
        path,
        commandIndex,
        'scope',
        hasPartIds
          ? 'partIds and groupId scopes are mutually exclusive'
          : 'expected exactly one of partIds or groupId',
      ),
    )
  }

  if (hasPartIds) {
    if (!Array.isArray(scope.partIds)) {
      issues.push(
        issue(
          'invalid-part-scope',
          `${path}.partIds`,
          commandIndex,
          'partIds',
          'expected an array of part ids',
        ),
      )
    } else {
      if (scope.partIds.length < 1) {
        issues.push(
          issue(
            'invalid-part-scope',
            `${path}.partIds`,
            commandIndex,
            'partIds',
            'expected at least one part id',
          ),
        )
      }
      if (scope.partIds.length > MAX_BULK_EDIT_PARTS) {
        issues.push(
          issue(
            'invalid-part-scope',
            `${path}.partIds`,
            commandIndex,
            'partIds',
            `expected at most ${MAX_BULK_EDIT_PARTS} part ids`,
          ),
        )
      }
      const seen = new Set<string>()
      scope.partIds.forEach((partId, memberIndex) => {
        validateReferenceId(
          partId,
          `${path}.partIds[${memberIndex}]`,
          commandIndex,
          'partIds',
          issues,
        )
        if (typeof partId === 'string') {
          if (seen.has(partId)) {
            issues.push(
              issue(
                'invalid-part-scope',
                `${path}.partIds[${memberIndex}]`,
                commandIndex,
                'partIds',
                `duplicate part id "${partId}"`,
              ),
            )
          }
          seen.add(partId)
        }
      })
    }
  }

  if (hasGroupId) {
    validateReferenceId(
      scope.groupId,
      `${path}.groupId`,
      commandIndex,
      'groupId',
      issues,
    )
  }

  if ('includeDescendants' in scope) {
    if (typeof scope.includeDescendants !== 'boolean') {
      issues.push(
        issue(
          'invalid-part-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'expected a boolean includeDescendants value',
        ),
      )
    } else if (!hasGroupId) {
      issues.push(
        issue(
          'invalid-part-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'includeDescendants requires a groupId scope',
        ),
      )
    }
  }

  if ('nameFilter' in scope) {
    const filter = scope.nameFilter
    const filterPath = `${path}.nameFilter`
    if (!isRecord(filter)) {
      issues.push(
        issue(
          'invalid-part-scope',
          filterPath,
          commandIndex,
          'nameFilter',
          'expected a name filter object',
        ),
      )
    } else {
      for (const field of Object.keys(filter)) {
        if (field !== 'kind' && field !== 'value') {
          issues.push(
            issue(
              'unknown-field',
              `${filterPath}.${field}`,
              commandIndex,
              'nameFilter',
              `unknown name filter field "${field}"`,
            ),
          )
        }
      }
      if (!('kind' in filter)) {
        issues.push(
          issue(
            'missing-field',
            `${filterPath}.kind`,
            commandIndex,
            'nameFilter',
            'missing name filter kind',
          ),
        )
      } else if (
        typeof filter.kind !== 'string' ||
        !(BULK_NAME_FILTER_KINDS as readonly string[]).includes(filter.kind)
      ) {
        issues.push(
          issue(
            'invalid-part-scope',
            `${filterPath}.kind`,
            commandIndex,
            'nameFilter',
            `expected a name filter kind of ${BULK_NAME_FILTER_KINDS.join(', ')}`,
          ),
        )
      }
      if (!('value' in filter)) {
        issues.push(
          issue(
            'missing-field',
            `${filterPath}.value`,
            commandIndex,
            'nameFilter',
            'missing name filter value',
          ),
        )
      } else if (
        typeof filter.value !== 'string' ||
        filter.value.trim().length === 0 ||
        codePointLength(filter.value) > MAX_CLIP_NAME_LENGTH
      ) {
        issues.push(
          issue(
            'invalid-part-scope',
            `${filterPath}.value`,
            commandIndex,
            'nameFilter',
            `expected a nonblank name filter value of at most ${MAX_CLIP_NAME_LENGTH} Unicode code points`,
          ),
        )
      }
    }
  }
}

function validateBulkEditParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, BULK_EDIT_PARTS_FIELDS, path, commandIndex, issues)

  if (!('scope' in command)) {
    issues.push(
      issue('missing-field', `${path}.scope`, commandIndex, 'scope', 'missing scope'),
    )
  } else {
    validateBulkPartScope(command.scope, `${path}.scope`, commandIndex, issues)
  }

  if (!('previewRevision' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'missing previewRevision',
      ),
    )
  } else if (!isRevision(command.previewRevision)) {
    issues.push(
      issue(
        'invalid-preview-revision',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'expected a nonnegative safe integer previewRevision',
      ),
    )
  }

  let hasPatchField = false
  if ('name' in command) {
    hasPatchField = true
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    hasPatchField = true
    validateColor(
      command.baseColor,
      `${path}.baseColor`,
      commandIndex,
      issues,
      'baseColor',
    )
  }
  if ('materialId' in command) {
    hasPatchField = true
    validateReferenceId(
      command.materialId,
      `${path}.materialId`,
      commandIndex,
      'materialId',
      issues,
    )
  }
  if ('translation' in command) {
    hasPatchField = true
    validateStrictVec3(
      command.translation,
      `${path}.translation`,
      commandIndex,
      'translation',
      issues,
    )
  }
  if ('rotation' in command) {
    hasPatchField = true
    validateStrictQuaternion(
      command.rotation,
      `${path}.rotation`,
      commandIndex,
      'rotation',
      issues,
    )
  }
  if ('scale' in command) {
    hasPatchField = true
    validateStrictPositiveScale(
      command.scale,
      `${path}.scale`,
      commandIndex,
      issues,
    )
  }

  if (!hasPatchField) {
    issues.push(
      issue(
        'invalid-part-update',
        `${path}.type`,
        commandIndex,
        'type',
        'expected at least one of name, baseColor, materialId, translation, rotation or scale',
      ),
    )
  }
}

function validateSetPivot(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_PIVOT_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('pivot' in command)) {
    issues.push(
      issue('missing-field', `${path}.pivot`, commandIndex, 'pivot', 'missing pivot'),
    )
  } else {
    validateStrictVec3(
      command.pivot,
      `${path}.pivot`,
      commandIndex,
      'pivot',
      issues,
    )
  }
}

function validateDeletePart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DELETE_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
}

function validateDeleteGroup(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DELETE_GROUP_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'groupId', issues)

  if ('subtree' in command && typeof command.subtree !== 'boolean') {
    issues.push(
      issue(
        'invalid-subtree',
        `${path}.subtree`,
        commandIndex,
        'subtree',
        'expected a boolean subtree value',
      ),
    )
  }

  if ('previewRevision' in command) {
    if (!isRevision(command.previewRevision)) {
      issues.push(
        issue(
          'invalid-preview-revision',
          `${path}.previewRevision`,
          commandIndex,
          'previewRevision',
          'expected a nonnegative safe integer previewRevision',
        ),
      )
    }
  } else if (command.subtree === true) {
    issues.push(
      issue(
        'missing-field',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'subtree delete-group requires previewRevision from delete-group-preview',
      ),
    )
  }
}

function validateUpdateAnnularRecipe(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, UPDATE_ANNULAR_RECIPE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  let hasOverride = false
  for (const field of ['innerRadius', 'outerRadius', 'height'] as const) {
    if (!(field in command)) {
      continue
    }
    hasOverride = true
    if (!isFiniteNumber(command[field]) || (command[field] as number) <= 0) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a finite number greater than 0`,
        ),
      )
    }
  }
  if ('spanDegrees' in command) {
    hasOverride = true
    if (
      !isFiniteNumber(command.spanDegrees) ||
      (command.spanDegrees as number) <= 0 ||
      (command.spanDegrees as number) > 360
    ) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.spanDegrees`,
          commandIndex,
          'spanDegrees',
          'expected spanDegrees to be a finite number in the (0, 360] range',
        ),
      )
    }
  }
  if ('segments' in command) {
    hasOverride = true
    if (
      typeof command.segments !== 'number' ||
      !Number.isSafeInteger(command.segments) ||
      command.segments < MIN_ANNULAR_SEGMENTS ||
      command.segments > MAX_ANNULAR_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be a safe integer in the ${MIN_ANNULAR_SEGMENTS}-${MAX_ANNULAR_SEGMENTS} range`,
        ),
      )
    }
  }
  if ('contour' in command) {
    hasOverride = true
    const contourIssue = validateAnnularContour(command.contour)
    if (contourIssue !== null) {
      const codeByReason = {
        'invalid-contour': 'invalid-contour',
        'invalid-radial': 'invalid-contour-radial',
        'invalid-axial': 'invalid-contour-axial',
        'degenerate-segment': 'degenerate-contour',
        'degenerate-bore': 'degenerate-bore',
        'degenerate-contour': 'degenerate-contour',
        'self-intersecting': 'self-intersecting-contour',
      } as const
      let issuePath = `${path}.contour`
      let issueField = 'contour'
      if (contourIssue.pointIndex !== undefined) {
        const coordinate =
          contourIssue.reason === 'invalid-radial'
            ? '.radial'
            : contourIssue.reason === 'invalid-axial'
              ? '.axial'
              : ''
        issuePath = `${path}.contour[${contourIssue.pointIndex}]${coordinate}`
        issueField = `contour[${contourIssue.pointIndex}]${coordinate}`
      }
      issues.push(
        issue(
          codeByReason[contourIssue.reason],
          issuePath,
          commandIndex,
          issueField,
          contourIssue.message,
        ),
      )
    }
  }
  if (!hasOverride) {
    issues.push(
      issue(
        'invalid-recipe-update',
        `${path}.type`,
        commandIndex,
        'type',
        'expected at least one annular dimension override',
      ),
    )
  }
}

function validateUpdateLongitudinalLoft(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    UPDATE_LONGITUDINAL_LOFT_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  const badUpdate = (field: string, message: string) =>
    issues.push(
      issue(
        'invalid-recipe-update',
        `${path}.${field}`,
        commandIndex,
        field,
        message,
      ),
    )

  let hasOverride = false
  if ('stations' in command) {
    hasOverride = true
    const stationsIssue = validateParametricStationList(
      command.stations,
      command.interpolation === 'bezier' ? 'bezier' : undefined,
    )
    if (stationsIssue !== null) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.${stationsIssue.field}`,
          commandIndex,
          stationsIssue.field,
          stationsIssue.message,
        ),
      )
    }
  }
  if ('segments' in command) {
    hasOverride = true
    if (
      typeof command.segments !== 'number' ||
      !Number.isSafeInteger(command.segments) ||
      command.segments < MIN_PARAMETRIC_LOFT_SEGMENTS ||
      command.segments > MAX_PARAMETRIC_LOFT_SEGMENTS
    )
      badUpdate(
        'segments',
        `expected segments to be a safe integer in the ${MIN_PARAMETRIC_LOFT_SEGMENTS}-${MAX_PARAMETRIC_LOFT_SEGMENTS} range`,
      )
  }
  if ('axis' in command) {
    hasOverride = true
    if (
      typeof command.axis !== 'string' ||
      !(EDIT_AXIS_VALUES as readonly string[]).includes(command.axis)
    ) {
      badUpdate('axis', `expected axis to be one of ${EDIT_AXIS_VALUES.join(', ')}`)
    }
  }
  if ('interpolation' in command) {
    hasOverride = true
    if (
      typeof command.interpolation !== 'string' ||
      !(PARAMETRIC_LOFT_INTERPOLATION_VALUES as readonly string[]).includes(
        command.interpolation,
      )
    ) {
      badUpdate(
        'interpolation',
        `expected interpolation to be one of ${PARAMETRIC_LOFT_INTERPOLATION_VALUES.join(', ')}`,
      )
    }
  }
  if ('subdivisions' in command) {
    hasOverride = true
    const value = command.subdivisions
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 1) {
        badUpdate('subdivisions', 'expected subdivisions to be a positive integer')
      }
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (!Number.isSafeInteger(value[i]) || (value[i] as number) < 1) {
          badUpdate(
            `subdivisions[${i}]`,
            'expected each subdivision count to be a positive integer',
          )
          break
        }
      }
      if (value.length === 0) {
        badUpdate('subdivisions', 'expected at least one subdivision count')
      }
    } else {
      badUpdate(
        'subdivisions',
        'expected subdivisions to be a positive integer or a list of per-gap positive integers',
      )
    }
  }
  if ('caps' in command) {
    hasOverride = true
    if (typeof command.caps !== 'boolean') {
      badUpdate('caps', 'expected a boolean caps value')
    }
  }
  if ('smoothShading' in command) {
    hasOverride = true
    if (typeof command.smoothShading !== 'boolean') {
      badUpdate('smoothShading', 'expected a boolean smoothShading value')
    }
  }
  if (!hasOverride) {
    issues.push(
      issue(
        'invalid-recipe-update',
        `${path}.type`,
        commandIndex,
        'type',
        'expected at least one loft parameter override',
      ),
    )
  }
}

function validateUpdateRadialAssembly(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    UPDATE_RADIAL_ASSEMBLY_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'sourceGroupId', issues)

  let hasOverride = false
  if ('count' in command) {
    hasOverride = true
    if (
      typeof command.count !== 'number' ||
      !Number.isSafeInteger(command.count) ||
      command.count < MIN_EXPANSION_STEPS ||
      command.count > MAX_EXPANSION_STEPS_PER_COMMAND
    ) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.count`,
          commandIndex,
          'count',
          `expected count to be a safe integer in the ${MIN_EXPANSION_STEPS}-${MAX_EXPANSION_STEPS_PER_COMMAND} range`,
        ),
      )
    }
  }
  if ('radius' in command) {
    hasOverride = true
    if (!isFiniteNumber(command.radius) || (command.radius as number) <= 0) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.radius`,
          commandIndex,
          'radius',
          'expected radius to be a finite number greater than 0',
        ),
      )
    }
  }
  if ('phaseDegrees' in command) {
    hasOverride = true
    if (!isFiniteNumber(command.phaseDegrees)) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.phaseDegrees`,
          commandIndex,
          'phaseDegrees',
          'expected phaseDegrees to be a finite number',
        ),
      )
    }
  }
  if ('sweepDegrees' in command) {
    hasOverride = true
    if (
      !isFiniteNumber(command.sweepDegrees) ||
      Math.abs(command.sweepDegrees as number) > MAX_RADIAL_SWEEP_DEGREES
    ) {
      issues.push(
        issue(
          'invalid-recipe-update',
          `${path}.sweepDegrees`,
          commandIndex,
          'sweepDegrees',
          `expected sweepDegrees to be a finite number in the -${MAX_RADIAL_SWEEP_DEGREES}-${MAX_RADIAL_SWEEP_DEGREES} range`,
        ),
      )
    }
  }
  if (!hasOverride) {
    issues.push(
      issue(
        'invalid-recipe-update',
        `${path}.type`,
        commandIndex,
        'type',
        'expected at least one radial layout override',
      ),
    )
  }
}

function validateBakeRecipe(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, BAKE_RECIPE_FIELDS, path, commandIndex, issues)
  const hasPartId = 'partId' in command
  const hasSourceGroupId = 'sourceGroupId' in command
  if (hasPartId) {
    validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  }
  if (hasSourceGroupId) {
    validateRequiredReferenceId(
      command,
      path,
      commandIndex,
      'sourceGroupId',
      issues,
    )
  }
  if (hasPartId === hasSourceGroupId) {
    issues.push(
      issue(
        'invalid-recipe',
        `${path}.type`,
        commandIndex,
        'type',
        'bake-recipe requires exactly one of partId or sourceGroupId',
      ),
    )
  }
}

function validateDuplicatePart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    DUPLICATE_PART_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('newPartId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.newPartId`,
        commandIndex,
        'newPartId',
        'missing newPartId',
      ),
    )
  } else {
    validateStableId(
      command.newPartId,
      `${path}.newPartId`,
      commandIndex,
      'newPartId',
      issues,
    )
  }

  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if ('mirrorAxis' in command) {
    if (
      typeof command.mirrorAxis !== 'string' ||
      !EDIT_AXES.includes(command.mirrorAxis as EditAxis)
    ) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.mirrorAxis`,
          commandIndex,
          'mirrorAxis',
          'expected one of "x", "y", "z"',
        ),
      )
    }
  }
}

function validateCreateClip(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_CLIP_FIELDS, path, commandIndex, issues)

  if (!('clipId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.clipId`,
        commandIndex,
        'clipId',
        'missing clipId',
      ),
    )
  } else {
    validateStableId(
      command.clipId,
      `${path}.clipId`,
      commandIndex,
      'clipId',
      issues,
    )
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if ('endFrame' in command) {
    validateFrameValue(
      command.endFrame,
      `${path}.endFrame`,
      commandIndex,
      'endFrame',
      true,
      issues,
    )
  }

  if ('loop' in command) {
    validateLoop(command.loop, `${path}.loop`, commandIndex, issues)
  }
}

function validateUpdateClip(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, UPDATE_CLIP_FIELDS, path, commandIndex, issues)
  if ('capturePoseId' in command || 'poseName' in command || 'poseFrame' in command) {
    validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
    validateRequiredReferenceId(command, path, commandIndex, 'capturePoseId', issues)
    validateName(command.poseName, path + '.poseName', commandIndex, issues)
    validateFrameValue(command.poseFrame, path + '.poseFrame', commandIndex, 'poseFrame', false, issues)
    if ('name' in command || 'loop' in command || 'endFrame' in command)
      issues.push(issue('edit-failed', path, commandIndex, 'capturePoseId', 'Capture separately from clip metadata changes'))
    return
  }

  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)

  let hasMetadataField = false
  if ('name' in command) {
    hasMetadataField = true
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('endFrame' in command) {
    hasMetadataField = true
    validateFrameValue(
      command.endFrame,
      `${path}.endFrame`,
      commandIndex,
      'endFrame',
      true,
      issues,
    )
  }
  if ('loop' in command) {
    hasMetadataField = true
    validateLoop(command.loop, `${path}.loop`, commandIndex, issues)
  }

  if (!hasMetadataField) {
    issues.push(
      issue(
        'invalid-clip-update',
        `${path}.type`,
        commandIndex,
        'type',
        'expected at least one of name, endFrame or loop',
      ),
    )
  }
}

function validateDeleteClip(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DELETE_CLIP_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
}

function validateSetKey(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_KEY_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('frame' in command)) {
    issues.push(
      issue('missing-field', `${path}.frame`, commandIndex, 'frame', 'missing frame'),
    )
  } else {
    validateFrameValue(
      command.frame,
      `${path}.frame`,
      commandIndex,
      'frame',
      false,
      issues,
    )
  }

  if (!('position' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.position`,
        commandIndex,
        'position',
        'missing position',
      ),
    )
  } else {
    validateStrictVec3(
      command.position,
      `${path}.position`,
      commandIndex,
      'position',
      issues,
    )
  }

  if (!('rotation' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.rotation`,
        commandIndex,
        'rotation',
        'missing rotation',
      ),
    )
  } else {
    validateStrictQuaternion(
      command.rotation,
      `${path}.rotation`,
      commandIndex,
      'rotation',
      issues,
    )
  }

  if ('scale' in command) {
    validateStrictVec3(
      command.scale,
      `${path}.scale`,
      commandIndex,
      'scale',
      issues,
    )
  }
}

function validateMoveKey(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, MOVE_KEY_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  for (const field of ['fromFrame', 'toFrame'] as const) {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
    } else {
      validateFrameValue(
        command[field],
        `${path}.${field}`,
        commandIndex,
        field,
        false,
        issues,
      )
    }
  }
}

function validateDeleteKey(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DELETE_KEY_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('frame' in command)) {
    issues.push(
      issue('missing-field', `${path}.frame`, commandIndex, 'frame', 'missing frame'),
    )
  } else {
    validateFrameValue(
      command.frame,
      `${path}.frame`,
      commandIndex,
      'frame',
      false,
      issues,
    )
  }
}

function validateAnimateRotation(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ANIMATE_ROTATION_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'nodeId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }

  if (!('turns' in command)) {
    issues.push(
      issue('missing-field', `${path}.turns`, commandIndex, 'turns', 'missing turns'),
    )
  } else if (
    !isFiniteNumber(command.turns) ||
    command.turns === 0 ||
    Math.abs(command.turns) > MAX_ANIMATE_ROTATION_TURNS
  ) {
    issues.push(
      issue(
        'invalid-turns',
        `${path}.turns`,
        commandIndex,
        'turns',
        `expected a finite non-zero turns within ±${MAX_ANIMATE_ROTATION_TURNS}`,
      ),
    )
  }

  let startFrame: number | null = null
  let endFrame: number | null = null
  for (const field of ['startFrame', 'endFrame'] as const) {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
    } else {
      validateFrameValue(
        command[field],
        `${path}.${field}`,
        commandIndex,
        field,
        false,
        issues,
      )
      if (
        typeof command[field] === 'number' &&
        Number.isSafeInteger(command[field]) &&
        (command[field] as number) >= 0
      ) {
        if (field === 'startFrame') startFrame = command[field] as number
        else endFrame = command[field] as number
      }
    }
  }
  if (startFrame !== null && endFrame !== null && endFrame <= startFrame) {
    issues.push(
      issue(
        'invalid-animate-range',
        `${path}.endFrame`,
        commandIndex,
        'endFrame',
        `endFrame ${endFrame} must be greater than startFrame ${startFrame}`,
      ),
    )
  }

  if ('phaseDegrees' in command && !isFiniteNumber(command.phaseDegrees)) {
    issues.push(
      issue(
        'invalid-phase',
        `${path}.phaseDegrees`,
        commandIndex,
        'phaseDegrees',
        'expected a finite phaseDegrees',
      ),
    )
  }

  if (
    'onConflict' in command &&
    (typeof command.onConflict !== 'string' ||
      !(ANIMATE_ROTATION_CONFLICT_VALUES as readonly string[]).includes(
        command.onConflict,
      ))
  ) {
    issues.push(
      issue(
        'invalid-rotation-conflict',
        `${path}.onConflict`,
        commandIndex,
        'onConflict',
        `expected one of ${ANIMATE_ROTATION_CONFLICT_VALUES.map((value) => `"${value}"`).join(', ')}`,
      ),
    )
  }
}

/** Shared shape checks for the multi-target motion commands' frame range. */
function validateAnimateMotionFrames(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  let startFrame: number | null = null
  let endFrame: number | null = null
  for (const field of ['startFrame', 'endFrame'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else {
      validateFrameValue(
        command[field],
        `${path}.${field}`,
        commandIndex,
        field,
        false,
        issues,
      )
      if (
        typeof command[field] === 'number' &&
        Number.isSafeInteger(command[field]) &&
        (command[field] as number) >= 0
      ) {
        if (field === 'startFrame') startFrame = command[field] as number
        else endFrame = command[field] as number
      }
    }
  }
  if (startFrame !== null && endFrame !== null && endFrame <= startFrame) {
    issues.push(
      issue(
        'invalid-animate-range',
        `${path}.endFrame`,
        commandIndex,
        'endFrame',
        `endFrame ${endFrame} must be greater than startFrame ${startFrame}`,
      ),
    )
  }
}

/** Shared shape checks for the multi-target motion commands (lowpoly-modler-1p3.16). */
function validateAnimateMotionCommon(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
  maxCycles: number,
): void {
  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)

  if (!('nodeIds' in command)) {
    issues.push(
      issue('missing-field', `${path}.nodeIds`, commandIndex, 'nodeIds', 'missing nodeIds'),
    )
  } else if (!Array.isArray(command.nodeIds)) {
    issues.push(
      issue(
        'invalid-node-ids',
        `${path}.nodeIds`,
        commandIndex,
        'nodeIds',
        'expected an array of stored node id strings',
      ),
    )
  } else {
    const nodeIds = command.nodeIds
    if (nodeIds.length < 1 || nodeIds.length > MAX_ANIMATE_TARGET_NODES) {
      issues.push(
        issue(
          'invalid-node-ids',
          `${path}.nodeIds`,
          commandIndex,
          'nodeIds',
          `expected between 1 and ${MAX_ANIMATE_TARGET_NODES} node ids, got ${nodeIds.length}`,
        ),
      )
    }
    const seen = new Set<string>()
    nodeIds.forEach((nodeId, nodeIndex) => {
      validateReferenceId(
        nodeId,
        `${path}.nodeIds[${nodeIndex}]`,
        commandIndex,
        'nodeIds',
        issues,
      )
      if (typeof nodeId === 'string') {
        if (seen.has(nodeId)) {
          issues.push(
            issue(
              'invalid-node-ids',
              `${path}.nodeIds[${nodeIndex}]`,
              commandIndex,
              'nodeIds',
              `duplicate node id "${nodeId}"`,
            ),
          )
        }
        seen.add(nodeId)
      }
    })
  }

  if (!('cycles' in command)) {
    issues.push(
      issue('missing-field', `${path}.cycles`, commandIndex, 'cycles', 'missing cycles'),
    )
  } else if (
    !isFiniteNumber(command.cycles) ||
    command.cycles === 0 ||
    Math.abs(command.cycles) > maxCycles
  ) {
    issues.push(
      issue(
        'invalid-cycles',
        `${path}.cycles`,
        commandIndex,
        'cycles',
        `expected a finite non-zero cycles within ±${maxCycles}`,
      ),
    )
  }

  validateAnimateMotionFrames(command, path, commandIndex, issues)

  if ('phaseCycles' in command && !isFiniteNumber(command.phaseCycles)) {
    issues.push(
      issue(
        'invalid-phase-cycles',
        `${path}.phaseCycles`,
        commandIndex,
        'phaseCycles',
        'expected a finite phaseCycles',
      ),
    )
  }

  if ('staggerCycles' in command && !isFiniteNumber(command.staggerCycles)) {
    issues.push(
      issue(
        'invalid-stagger-cycles',
        `${path}.staggerCycles`,
        commandIndex,
        'staggerCycles',
        'expected a finite staggerCycles',
      ),
    )
  }

  if (
    'onConflict' in command &&
    (typeof command.onConflict !== 'string' ||
      !(ANIMATE_MOTION_CONFLICT_VALUES as readonly string[]).includes(
        command.onConflict,
      ))
  ) {
    issues.push(
      issue(
        'invalid-motion-conflict',
        `${path}.onConflict`,
        commandIndex,
        'onConflict',
        `expected one of ${ANIMATE_MOTION_CONFLICT_VALUES.map((value) => `"${value}"`).join(', ')}`,
      ),
    )
  }
}

function validateAnimateOrbit(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ANIMATE_ORBIT_FIELDS, path, commandIndex, issues)
  validateAnimateMotionCommon(command, path, commandIndex, issues, MAX_ANIMATE_ORBIT_CYCLES)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }

  if (!('pivot' in command)) {
    issues.push(
      issue('missing-field', `${path}.pivot`, commandIndex, 'pivot', 'missing pivot'),
    )
  } else {
    validateStrictVec3(command.pivot, `${path}.pivot`, commandIndex, 'pivot', issues)
  }

  if ('alignRotation' in command && typeof command.alignRotation !== 'boolean') {
    issues.push(
      issue(
        'invalid-align-rotation',
        `${path}.alignRotation`,
        commandIndex,
        'alignRotation',
        'expected a boolean alignRotation',
      ),
    )
  }
}

function validateAnimateOscillate(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ANIMATE_OSCILLATE_FIELDS, path, commandIndex, issues)
  if (('rotationWave' in command && typeof command.rotationWave !== 'boolean') ||
      ('frameStep' in command && (command.rotationWave !== true || typeof command.frameStep !== 'number' ||
        !Number.isSafeInteger(command.frameStep) || command.frameStep < 1)) ||
      ('endAmplitude' in command && (command.rotationWave !== true || !isFiniteNumber(command.endAmplitude) ||
        command.endAmplitude < 0))) {
    issues.push(issue('invalid-amplitude', path, commandIndex, 'rotationWave', 'Invalid rotation wave parameters'))
  }
  validateAnimateMotionCommon(command, path, commandIndex, issues, MAX_ANIMATE_OSCILLATE_CYCLES)

  if (!('direction' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.direction`,
        commandIndex,
        'direction',
        'missing direction',
      ),
    )
  } else if (!isRecord(command.direction)) {
    issues.push(
      issue(
        'invalid-direction',
        `${path}.direction`,
        commandIndex,
        'direction',
        'expected a { x, y, z } direction object',
      ),
    )
  } else {
    validateStrictVec3(
      command.direction,
      `${path}.direction`,
      commandIndex,
      'direction',
      issues,
    )
    const { x, y, z } = command.direction
    if (
      isFiniteNumber(x) &&
      isFiniteNumber(y) &&
      isFiniteNumber(z) &&
      Math.hypot(x, y, z) === 0
    ) {
      issues.push(
        issue(
          'invalid-direction',
          `${path}.direction`,
          commandIndex,
          'direction',
          'expected a nonzero direction vector',
        ),
      )
    }
  }

  if (!('amplitude' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.amplitude`,
        commandIndex,
        'amplitude',
        'missing amplitude',
      ),
    )
  } else if (!isFiniteNumber(command.amplitude) || command.amplitude < 0) {
    issues.push(
      issue(
        'invalid-amplitude',
        `${path}.amplitude`,
        commandIndex,
        'amplitude',
        'expected a finite amplitude >= 0',
      ),
    )
  }
}

function validateAnimatePulse(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ANIMATE_PULSE_FIELDS, path, commandIndex, issues)
  validateAnimateMotionCommon(command, path, commandIndex, issues, MAX_ANIMATE_OSCILLATE_CYCLES)

  if (!('amplitude' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.amplitude`,
        commandIndex,
        'amplitude',
        'missing amplitude',
      ),
    )
  } else if (
    !isFiniteNumber(command.amplitude) ||
    command.amplitude < 0 ||
    command.amplitude >= 1
  ) {
    issues.push(
      issue(
        'invalid-pulse-amplitude',
        `${path}.amplitude`,
        commandIndex,
        'amplitude',
        'expected a finite amplitude in [0, 1); values >= 1 would drive the scale factor to zero or negative',
      ),
    )
  }
}

function validateSimplifyParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SIMPLIFY_PARTS_FIELDS, path, commandIndex, issues)
  if (('targetRatio' in command || 'candidateDigest' in command) &&
      (typeof command.partId !== 'string' || !isFiniteNumber(command.targetRatio) ||
       command.targetRatio <= 0 || command.targetRatio >= 1 || typeof command.candidateDigest !== 'string' ||
       !/^[a-f0-9]{64}$/.test(command.candidateDigest))) {
    issues.push(issue('invalid-simplify-scope', path, commandIndex, 'partId',
      'Reduction requires one partId, targetRatio and the preview candidateDigest'))
  }

  if ('groupId' in command) {
    validateReferenceId(command.groupId, `${path}.groupId`, commandIndex, 'groupId', issues)
  }
  if ('partId' in command) {
    validateReferenceId(command.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }
  if ('groupId' in command && 'partId' in command) {
    issues.push(
      issue(
        'invalid-simplify-scope',
        `${path}.partId`,
        commandIndex,
        'partId',
        'groupId and partId scopes are mutually exclusive',
      ),
    )
  }
  if ('includeDescendants' in command) {
    if (typeof command.includeDescendants !== 'boolean') {
      issues.push(
        issue(
          'invalid-simplify-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'expected a boolean includeDescendants value',
        ),
      )
    } else if (!('groupId' in command)) {
      issues.push(
        issue(
          'invalid-simplify-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'includeDescendants requires a groupId scope',
        ),
      )
    }
  }

  if (!('previewRevision' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'missing previewRevision',
      ),
    )
  } else if (!isRevision(command.previewRevision)) {
    issues.push(
      issue(
        'invalid-preview-revision',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'expected a nonnegative safe integer previewRevision',
      ),
    )
  }
}

function validatePackParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PACK_PARTS_FIELDS, path, commandIndex, issues)

  if ('groupId' in command) {
    validateReferenceId(command.groupId, `${path}.groupId`, commandIndex, 'groupId', issues)
  }
  if ('partId' in command) {
    validateReferenceId(command.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }
  if ('groupId' in command && 'partId' in command) {
    issues.push(
      issue(
        'invalid-pack-scope',
        `${path}.partId`,
        commandIndex,
        'partId',
        'groupId and partId scopes are mutually exclusive',
      ),
    )
  }
  if ('includeDescendants' in command) {
    if (typeof command.includeDescendants !== 'boolean') {
      issues.push(
        issue(
          'invalid-pack-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'expected a boolean includeDescendants value',
        ),
      )
    } else if (!('groupId' in command)) {
      issues.push(
        issue(
          'invalid-pack-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'includeDescendants requires a groupId scope',
        ),
      )
    }
  }
  if ('solidIslandSize' in command) {
    if (
      typeof command.solidIslandSize !== 'number' ||
      !Number.isSafeInteger(command.solidIslandSize) ||
      command.solidIslandSize < 2 ||
      command.solidIslandSize > 256
    ) {
      issues.push(
        issue(
          'invalid-solid-island-size',
          `${path}.solidIslandSize`,
          commandIndex,
          'solidIslandSize',
          'expected an integer solidIslandSize from 2 to 256',
        ),
      )
    }
  }
  if ('gutter' in command) {
    if (
      typeof command.gutter !== 'number' ||
      !Number.isSafeInteger(command.gutter) ||
      command.gutter < 0 ||
      command.gutter > 8
    ) {
      issues.push(
        issue(
          'invalid-gutter',
          `${path}.gutter`,
          commandIndex,
          'gutter',
          'expected an integer gutter from 0 to 8',
        ),
      )
    }
  }

  if (!('previewRevision' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'missing previewRevision',
      ),
    )
  } else if (!isRevision(command.previewRevision)) {
    issues.push(
      issue(
        'invalid-preview-revision',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'expected a nonnegative safe integer previewRevision',
      ),
    )
  }
}

function validateSetPrimitiveSegments(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    SET_PRIMITIVE_SEGMENTS_FIELDS,
    path,
    commandIndex,
    issues,
  )

  if ('groupId' in command) {
    validateReferenceId(command.groupId, `${path}.groupId`, commandIndex, 'groupId', issues)
  }
  if ('partId' in command) {
    validateReferenceId(command.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }
  if ('groupId' in command && 'partId' in command) {
    issues.push(
      issue(
        'invalid-primitive-segments-scope',
        `${path}.partId`,
        commandIndex,
        'partId',
        'groupId and partId scopes are mutually exclusive',
      ),
    )
  }
  if ('includeDescendants' in command) {
    if (typeof command.includeDescendants !== 'boolean') {
      issues.push(
        issue(
          'invalid-primitive-segments-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'expected a boolean includeDescendants value',
        ),
      )
    } else if (!('groupId' in command)) {
      issues.push(
        issue(
          'invalid-primitive-segments-scope',
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'includeDescendants requires a groupId scope',
        ),
      )
    }
  }

  if (!('segments' in command)) {
    issues.push(
      issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'),
    )
  } else if (
    typeof command.segments !== 'number' ||
    !(ROUND_PRIMITIVE_SEGMENT_VALUES as readonly number[]).includes(command.segments)
  ) {
    issues.push(
      issue(
        'invalid-segments',
        `${path}.segments`,
        commandIndex,
        'segments',
        `expected segments to be one of ${ROUND_PRIMITIVE_SEGMENT_VALUES.join(', ')}`,
      ),
    )
  }

  if (!('previewRevision' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'missing previewRevision',
      ),
    )
  } else if (!isRevision(command.previewRevision)) {
    issues.push(
      issue(
        'invalid-preview-revision',
        `${path}.previewRevision`,
        commandIndex,
        'previewRevision',
        'expected a nonnegative safe integer previewRevision',
      ),
    )
  }
}

function validateMakeFacePaintable(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    MAKE_FACE_PAINTABLE_FIELDS,
    path,
    commandIndex,
    issues,
  )

  validateFaceTarget(command, path, commandIndex, issues, (value) => {
    validateReferenceId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
  })
}

function validateDrawFaceShape(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DRAW_FACE_SHAPE_FIELDS, path, commandIndex, issues)

  validateFaceTarget(command, path, commandIndex, issues, (value) => {
    validateReferenceId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
  })

  if (!('kind' in command)) {
    issues.push(
      issue('missing-field', `${path}.kind`, commandIndex, 'kind', 'missing kind'),
    )
  } else if (
    typeof command.kind !== 'string' ||
    !DRAW_FACE_SHAPE_KINDS.includes(command.kind as DrawFaceShapeKind)
  ) {
    issues.push(
      issue(
        'invalid-shape',
        `${path}.kind`,
        commandIndex,
        'kind',
        'expected "line", "rectangle", "filled-rectangle" or "filled-ellipse"',
      ),
    )
  }

  let space: EditCoordinateSpace = 'image'
  if ('space' in command) {
    if (
      typeof command.space === 'string' &&
      EDIT_COORDINATE_SPACES.includes(command.space as EditCoordinateSpace)
    ) {
      space = command.space as EditCoordinateSpace
    } else {
      issues.push(
        issue(
          'invalid-coordinate-space',
          `${path}.space`,
          commandIndex,
          'space',
          'expected "image" or "face"',
        ),
      )
    }
  }

  for (const field of ['start', 'end'] as const) {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
    } else {
      validatePoint(
        command[field],
        `${path}.${field}`,
        commandIndex,
        field,
        space,
        issues,
      )
    }
  }

  if (!('color' in command)) {
    issues.push(
      issue('missing-field', `${path}.color`, commandIndex, 'color', 'missing color'),
    )
  } else {
    validateColor(command.color, `${path}.color`, commandIndex, issues)
  }
}

function validateDrawFaceShapes(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DRAW_FACE_SHAPES_FIELDS, path, commandIndex, issues)

  validateFaceTarget(command, path, commandIndex, issues, (value) => {
    validateReferenceId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
  })

  if (!('shapes' in command)) {
    issues.push(
      issue('missing-field', `${path}.shapes`, commandIndex, 'shapes', 'missing shapes'),
    )
    return
  }
  const shapes = command.shapes
  if (!Array.isArray(shapes) || shapes.length < 1 || shapes.length > MAX_DRAW_FACE_SHAPES) {
    issues.push(
      issue(
        'invalid-draw-shapes',
        `${path}.shapes`,
        commandIndex,
        'shapes',
        `expected between 1 and ${MAX_DRAW_FACE_SHAPES} shapes`,
      ),
    )
    return
  }

  shapes.forEach((entry, shapeIndex) => {
    const entryPath = `${path}.shapes[${shapeIndex}]`
    if (!isRecord(entry)) {
      issues.push(
        issue(
          'invalid-draw-shapes',
          entryPath,
          commandIndex,
          'shapes',
          'expected a shape object with kind, start, end and color',
        ),
      )
      return
    }
    validateKnownFields(entry, DRAW_FACE_SHAPE_ENTRY_FIELDS, entryPath, commandIndex, issues)

    if (!('kind' in entry)) {
      issues.push(
        issue('missing-field', `${entryPath}.kind`, commandIndex, 'kind', 'missing kind'),
      )
    } else if (
      typeof entry.kind !== 'string'
      || !DRAW_FACE_SHAPE_KINDS.includes(entry.kind as DrawFaceShapeKind)
    ) {
      issues.push(
        issue(
          'invalid-shape',
          `${entryPath}.kind`,
          commandIndex,
          'kind',
          'expected "line", "rectangle", "filled-rectangle" or "filled-ellipse"',
        ),
      )
    }

    let space: EditCoordinateSpace = 'image'
    if ('space' in entry) {
      if (
        typeof entry.space === 'string'
        && EDIT_COORDINATE_SPACES.includes(entry.space as EditCoordinateSpace)
      ) {
        space = entry.space as EditCoordinateSpace
      } else {
        issues.push(
          issue(
            'invalid-coordinate-space',
            `${entryPath}.space`,
            commandIndex,
            'space',
            'expected "image" or "face"',
          ),
        )
      }
    }

    for (const field of ['start', 'end'] as const) {
      if (!(field in entry)) {
        issues.push(
          issue(
            'missing-field',
            `${entryPath}.${field}`,
            commandIndex,
            field,
            `missing ${field}`,
          ),
        )
      } else {
        validatePoint(entry[field], `${entryPath}.${field}`, commandIndex, field, space, issues)
      }
    }

    if (!('color' in entry)) {
      issues.push(
        issue('missing-field', `${entryPath}.color`, commandIndex, 'color', 'missing color'),
      )
    } else {
      validateColor(entry.color, `${entryPath}.color`, commandIndex, issues)
    }
  })
}

function validateReliefStrengthValue(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < MIN_RELIEF_STRENGTH ||
    value > MAX_RELIEF_STRENGTH
  ) {
    issues.push(
      issue(
        'invalid-relief-strength',
        path,
        commandIndex,
        field,
        `expected a finite strength in [${MIN_RELIEF_STRENGTH}, ${MAX_RELIEF_STRENGTH}]`,
      ),
    )
  }
}

function validateHeightSeedRect(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-relief-scope',
        path,
        commandIndex,
        'rect',
        'expected a { x, y, width, height } integer texel rect',
      ),
    )
    return
  }
  for (const key of Object.keys(value)) {
    if (!['x', 'y', 'width', 'height'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          'rect',
          `unknown field "${key}"`,
        ),
      )
    }
  }
  for (const field of ['x', 'y'] as const) {
    const component = value[field]
    if (
      typeof component !== 'number' ||
      !Number.isSafeInteger(component) ||
      component < 0
    ) {
      issues.push(
        issue(
          'invalid-relief-scope',
          `${path}.${field}`,
          commandIndex,
          'rect',
          `expected rect.${field} to be a nonnegative safe integer`,
        ),
      )
    }
  }
  for (const field of ['width', 'height'] as const) {
    const component = value[field]
    if (
      typeof component !== 'number' ||
      !Number.isSafeInteger(component) ||
      component < 1
    ) {
      issues.push(
        issue(
          'invalid-relief-scope',
          `${path}.${field}`,
          commandIndex,
          'rect',
          `expected rect.${field} to be a safe integer >= 1`,
        ),
      )
    }
  }
}

function validateGenerateHeightFromPaint(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    GENERATE_HEIGHT_FROM_PAINT_FIELDS,
    path,
    commandIndex,
    issues,
  )

  validateRequiredReferenceId(command, path, commandIndex, 'textureId', issues)

  let scope: HeightSeedScopeKind | null = null
  if (!('scope' in command)) {
    issues.push(
      issue('missing-field', `${path}.scope`, commandIndex, 'scope', 'missing scope'),
    )
  } else if (
    typeof command.scope !== 'string' ||
    !HEIGHT_SEED_SCOPES.includes(command.scope as HeightSeedScopeKind)
  ) {
    issues.push(
      issue(
        'invalid-relief-scope',
        `${path}.scope`,
        commandIndex,
        'scope',
        'expected scope "page", "face" or "rect"',
      ),
    )
  } else {
    scope = command.scope as HeightSeedScopeKind
  }

  if (scope === 'face') {
    if (!('faceId' in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.faceId`,
          commandIndex,
          'faceId',
          'missing faceId for face scope',
        ),
      )
    } else {
      validateReferenceId(command.faceId, `${path}.faceId`, commandIndex, 'faceId', issues)
    }
    if ('rect' in command) {
      issues.push(
        issue(
          'invalid-relief-scope',
          `${path}.rect`,
          commandIndex,
          'rect',
          'rect is forbidden for face scope; omit it',
        ),
      )
    }
  } else if (scope === 'rect') {
    if (!('rect' in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.rect`,
          commandIndex,
          'rect',
          'missing rect for rect scope',
        ),
      )
    } else {
      validateHeightSeedRect(command.rect, `${path}.rect`, commandIndex, issues)
    }
    if ('faceId' in command) {
      issues.push(
        issue(
          'invalid-relief-scope',
          `${path}.faceId`,
          commandIndex,
          'faceId',
          'faceId is forbidden for rect scope; omit it',
        ),
      )
    }
  } else if (scope === 'page') {
    if ('faceId' in command) {
      issues.push(
        issue(
          'invalid-relief-scope',
          `${path}.faceId`,
          commandIndex,
          'faceId',
          'faceId is forbidden for page scope; omit it',
        ),
      )
    }
    if ('rect' in command) {
      issues.push(
        issue(
          'invalid-relief-scope',
          `${path}.rect`,
          commandIndex,
          'rect',
          'rect is forbidden for page scope; omit it',
        ),
      )
    }
  }

  if ('invert' in command && typeof command.invert !== 'boolean') {
    issues.push(
      issue(
        'invalid-relief-scope',
        `${path}.invert`,
        commandIndex,
        'invert',
        'expected a boolean invert flag',
      ),
    )
  }

  if ('strength' in command) {
    validateReliefStrengthValue(
      command.strength,
      `${path}.strength`,
      commandIndex,
      'strength',
      issues,
    )
  }
}

function validateDrawHeightShape(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DRAW_HEIGHT_SHAPE_FIELDS, path, commandIndex, issues)

  validateFaceTarget(command, path, commandIndex, issues, (value) => {
    validateReferenceId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
  })

  if (!('kind' in command)) {
    issues.push(
      issue('missing-field', `${path}.kind`, commandIndex, 'kind', 'missing kind'),
    )
  } else if (
    typeof command.kind !== 'string' ||
    !DRAW_FACE_SHAPE_KINDS.includes(command.kind as DrawFaceShapeKind)
  ) {
    issues.push(
      issue(
        'invalid-shape',
        `${path}.kind`,
        commandIndex,
        'kind',
        'expected "line", "rectangle", "filled-rectangle" or "filled-ellipse"',
      ),
    )
  }

  let space: EditCoordinateSpace = 'image'
  if ('space' in command) {
    if (
      typeof command.space === 'string' &&
      EDIT_COORDINATE_SPACES.includes(command.space as EditCoordinateSpace)
    ) {
      space = command.space as EditCoordinateSpace
    } else {
      issues.push(
        issue(
          'invalid-coordinate-space',
          `${path}.space`,
          commandIndex,
          'space',
          'expected "image" or "face"',
        ),
      )
    }
  }

  for (const field of ['start', 'end'] as const) {
    if (!(field in command)) {
      issues.push(
        issue(
          'missing-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `missing ${field}`,
        ),
      )
    } else {
      validatePoint(command[field], `${path}.${field}`, commandIndex, field, space, issues)
    }
  }

  if (!('value' in command)) {
    issues.push(
      issue('missing-field', `${path}.value`, commandIndex, 'value', 'missing value'),
    )
  } else if (
    typeof command.value !== 'number' ||
    !Number.isSafeInteger(command.value) ||
    command.value < MIN_HEIGHT_VALUE ||
    command.value > MAX_HEIGHT_VALUE
  ) {
    issues.push(
      issue(
        'invalid-height-value',
        `${path}.value`,
        commandIndex,
        'value',
        `expected an integer height value in [${MIN_HEIGHT_VALUE}, ${MAX_HEIGHT_VALUE}]`,
      ),
    )
  }
}

function validateSetReliefStrength(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_RELIEF_STRENGTH_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'textureId', issues)
  if (!('strength' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.strength`,
        commandIndex,
        'strength',
        'missing strength',
      ),
    )
  } else {
    validateReliefStrengthValue(
      command.strength,
      `${path}.strength`,
      commandIndex,
      'strength',
      issues,
    )
  }
}

function validateSetReliefEnabled(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_RELIEF_ENABLED_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'textureId', issues)
  if (!('enabled' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.enabled`,
        commandIndex,
        'enabled',
        'missing enabled',
      ),
    )
  } else if (typeof command.enabled !== 'boolean') {
    issues.push(
      issue(
        'invalid-relief-scope',
        `${path}.enabled`,
        commandIndex,
        'enabled',
        'expected a boolean enabled flag',
      ),
    )
  }
}

function validateRemoveRelief(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, REMOVE_RELIEF_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'textureId', issues)
}

function validatePaintPatternGridField(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  field: 'columns' | 'rows',
  issues: EditDslIssue[],
): void {
  if (!(field in command)) return
  const value = command[field]
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 1
    || value > MAX_PAINT_PATTERN_GRID_AXIS
  ) {
    issues.push(
      issue(
        'invalid-count',
        `${path}.${field}`,
        commandIndex,
        field,
        `expected a safe integer ${field} in the 1-${MAX_PAINT_PATTERN_GRID_AXIS} range`,
      ),
    )
  }
}

function validatePaintPattern(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PAINT_PATTERN_FIELDS, path, commandIndex, issues)

  const hasFaceId = 'faceId' in command
  const hasFaceRef = 'faceRef' in command
  const hasSelector = 'selector' in command
  if (hasSelector && (hasFaceId || hasFaceRef)) {
    issues.push(
      issue(
        'invalid-face-reference',
        `${path}.selector`,
        commandIndex,
        'selector',
        'selector is mutually exclusive with faceId/faceRef; supply exactly one target mode',
      ),
    )
  } else if (hasSelector) {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  } else {
    validateFaceTarget(command, path, commandIndex, issues, (value) => {
      validateReferenceId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
    })
  }

  if (!('pattern' in command)) {
    issues.push(
      issue('missing-field', `${path}.pattern`, commandIndex, 'pattern', 'missing pattern'),
    )
  } else if (
    typeof command.pattern !== 'string'
    || !PAINT_PATTERN_KINDS.includes(command.pattern as PaintPatternKind)
  ) {
    issues.push(
      issue(
        'invalid-paint-pattern',
        `${path}.pattern`,
        commandIndex,
        'pattern',
        `expected one of ${PAINT_PATTERN_KINDS.join(', ')}`,
      ),
    )
  }

  if (!('color' in command)) {
    issues.push(
      issue('missing-field', `${path}.color`, commandIndex, 'color', 'missing color'),
    )
  } else {
    validateColor(command.color, `${path}.color`, commandIndex, issues)
  }

  validatePaintPatternGridField(command, path, commandIndex, 'columns', issues)
  validatePaintPatternGridField(command, path, commandIndex, 'rows', issues)

  // Parity phase is window-grid only; hazard/dotted phase is a texel
  // offset validated in the pattern-family block below.
  if ('phase' in command && command.pattern === 'window-grid') {
    const phase = command.phase
    if (typeof phase !== 'number' || !Number.isSafeInteger(phase) || (phase !== 0 && phase !== 1)) {
      issues.push(
        issue(
          'invalid-paint-pattern',
          `${path}.phase`,
          commandIndex,
          'phase',
          'expected a parity phase of 0 or 1',
        ),
      )
    }
  }

  // Slat options (P04) apply to vent/grille only; grid options to
  // window-grid only — a field supplied for the wrong pattern family
  // rejects by name instead of being silently ignored.
  const patternName = typeof command.pattern === 'string' ? command.pattern : undefined
  if (patternName === 'window-grid') {
    for (const field of ['pitch', 'axis', 'border', 'cross', 'width'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'invalid-paint-pattern',
            `${path}.${field}`,
            commandIndex,
            field,
            `${field} applies to vent/grille patterns only`,
          ),
        )
      }
    }
  } else if (patternName === 'hazard-bands' || patternName === 'dotted-lights') {
    for (const field of ['columns', 'rows', 'axis', 'border', 'cross'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'invalid-paint-pattern',
            `${path}.${field}`,
            commandIndex,
            field,
            `${field} does not apply to ${patternName} patterns`,
          ),
        )
      }
    }
    let effectivePitch = 16
    if ('pitch' in command) {
      const pitch = command.pitch
      if (
        typeof pitch !== 'number'
        || !Number.isSafeInteger(pitch)
        || pitch < 1
        || pitch > MAX_INDUSTRIAL_PANEL_PITCH
      ) {
        issues.push(
          issue(
            'invalid-count',
            `${path}.pitch`,
            commandIndex,
            'pitch',
            `expected a safe integer pitch in the 1-${MAX_INDUSTRIAL_PANEL_PITCH} range`,
          ),
        )
      } else {
        effectivePitch = pitch
      }
    }
    if ('width' in command) {
      const width = command.width
      if (
        typeof width !== 'number'
        || !Number.isSafeInteger(width)
        || width < 1
        || width > effectivePitch
      ) {
        issues.push(
          issue(
            'invalid-paint-pattern',
            `${path}.width`,
            commandIndex,
            'width',
            `expected a safe integer width in the 1-${effectivePitch} range (at most pitch)`,
          ),
        )
      }
    }
    if ('phase' in command) {
      const phase = command.phase
      if (typeof phase !== 'number' || !Number.isSafeInteger(phase) || phase < 0) {
        issues.push(
          issue(
            'invalid-paint-pattern',
            `${path}.phase`,
            commandIndex,
            'phase',
            'expected a nonnegative safe-integer texel phase offset',
          ),
        )
      }
    }
  } else if (patternName === 'vent' || patternName === 'grille') {
    for (const field of ['columns', 'rows', 'phase', 'width'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'invalid-paint-pattern',
            `${path}.${field}`,
            commandIndex,
            field,
            `${field} applies to window-grid patterns only`,
          ),
        )
      }
    }
    if ('pitch' in command) {
      const pitch = command.pitch
      if (
        typeof pitch !== 'number'
        || !Number.isSafeInteger(pitch)
        || pitch < 1
        || pitch > MAX_INDUSTRIAL_PANEL_PITCH
      ) {
        issues.push(
          issue(
            'invalid-count',
            `${path}.pitch`,
            commandIndex,
            'pitch',
            `expected a safe integer pitch in the 1-${MAX_INDUSTRIAL_PANEL_PITCH} range`,
          ),
        )
      }
    }
    if ('axis' in command) {
      const axis = command.axis
      if (
        typeof axis !== 'string'
        || !PAINT_SLAT_AXES.includes(axis as PaintSlatAxis)
      ) {
        issues.push(
          issue(
            'invalid-paint-pattern',
            `${path}.axis`,
            commandIndex,
            'axis',
            `expected one of ${PAINT_SLAT_AXES.join(', ')}`,
          ),
        )
      }
    }
    for (const field of ['border', 'cross'] as const) {
      if (field in command && typeof command[field] !== 'boolean') {
        issues.push(
          issue(
            'invalid-paint-pattern',
            `${path}.${field}`,
            commandIndex,
            field,
            `expected a boolean ${field}`,
          ),
        )
      }
    }
  }
}

function validateIndustrialPanels(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, INDUSTRIAL_PANELS_FIELDS, path, commandIndex, issues)

  const hasFaceId = 'faceId' in command
  const hasFaceRef = 'faceRef' in command
  const hasSelector = 'selector' in command
  if (hasSelector && (hasFaceId || hasFaceRef)) {
    issues.push(
      issue(
        'invalid-face-reference',
        `${path}.selector`,
        commandIndex,
        'selector',
        'selector is mutually exclusive with faceId/faceRef; supply exactly one target mode',
      ),
    )
  } else if (hasSelector) {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  } else {
    validateFaceTarget(command, path, commandIndex, issues, (value) => {
      validateReferenceId(value, `${path}.faceId`, commandIndex, 'faceId', issues)
    })
  }

  if (!('seed' in command)) {
    issues.push(
      issue('missing-field', `${path}.seed`, commandIndex, 'seed', 'missing seed'),
    )
  } else if (
    typeof command.seed !== 'number'
    || !Number.isSafeInteger(command.seed)
    || command.seed < 0
    || command.seed > MAX_SCATTER_SEED
  ) {
    issues.push(
      issue(
        'invalid-seed',
        `${path}.seed`,
        commandIndex,
        'seed',
        `expected a safe integer seed in the 0-${MAX_SCATTER_SEED} range`,
      ),
    )
  }

  if (!('density' in command)) {
    issues.push(
      issue('missing-field', `${path}.density`, commandIndex, 'density', 'missing density'),
    )
  } else if (
    typeof command.density !== 'number'
    || !Number.isFinite(command.density)
    || command.density < 0
    || command.density > 1
  ) {
    issues.push(
      issue(
        'invalid-density',
        `${path}.density`,
        commandIndex,
        'density',
        'expected a finite density in the 0-1 range',
      ),
    )
  }

  if (!('palette' in command)) {
    issues.push(
      issue('missing-field', `${path}.palette`, commandIndex, 'palette', 'missing palette'),
    )
  } else if (!Array.isArray(command.palette)) {
    issues.push(
      issue(
        'invalid-palette',
        `${path}.palette`,
        commandIndex,
        'palette',
        'expected an array of RGBA palette colours',
      ),
    )
  } else {
    if (
      command.palette.length < MIN_STRIPE_COLORS
      || command.palette.length > MAX_STRIPE_COLORS
    ) {
      issues.push(
        issue(
          'invalid-palette',
          `${path}.palette`,
          commandIndex,
          'palette',
          `expected ${MIN_STRIPE_COLORS}..${MAX_STRIPE_COLORS} palette colours, received ${command.palette.length}`,
        ),
      )
    }
    command.palette.forEach((color, entryIndex) => {
      validateColor(color, `${path}.palette[${entryIndex}]`, commandIndex, issues, 'palette')
    })
  }

  if ('pitch' in command) {
    const pitch = command.pitch
    if (
      typeof pitch !== 'number'
      || !Number.isSafeInteger(pitch)
      || pitch < 1
      || pitch > MAX_INDUSTRIAL_PANEL_PITCH
    ) {
      issues.push(
        issue(
          'invalid-count',
          `${path}.pitch`,
          commandIndex,
          'pitch',
          `expected a safe integer pitch in the 1-${MAX_INDUSTRIAL_PANEL_PITCH} range`,
        ),
      )
    }
  }

  if ('seamColor' in command) {
    validateColor(command.seamColor, `${path}.seamColor`, commandIndex, issues)
  }
  if ('wearColor' in command) {
    validateColor(command.wearColor, `${path}.wearColor`, commandIndex, issues)
  }
  if ('wearDensity' in command) {
    const wearDensity = command.wearDensity
    if (
      typeof wearDensity !== 'number'
      || !Number.isFinite(wearDensity)
      || wearDensity < 0
      || wearDensity > 1
    ) {
      issues.push(
        issue(
          'invalid-density',
          `${path}.wearDensity`,
          commandIndex,
          'wearDensity',
          'expected a finite wear density in the 0-1 range',
        ),
      )
    } else if (!('wearColor' in command)) {
      issues.push(
        issue(
          'invalid-density',
          `${path}.wearDensity`,
          commandIndex,
          'wearDensity',
          'wearDensity requires wearColor',
        ),
      )
    }
  }
  if ('toneVariation' in command) {
    const toneVariation = command.toneVariation
    if (
      typeof toneVariation !== 'number'
      || !Number.isFinite(toneVariation)
      || toneVariation < 0
      || toneVariation > 1
    ) {
      issues.push(
        issue(
          'invalid-tone-variation',
          `${path}.toneVariation`,
          commandIndex,
          'toneVariation',
          'expected a finite tone variation in the 0-1 range',
        ),
      )
    }
  }
}

function validateSetGroupPivot(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_GROUP_PIVOT_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'groupId', issues)

  if (!('pivot' in command)) {
    issues.push(
      issue('missing-field', `${path}.pivot`, commandIndex, 'pivot', 'missing pivot'),
    )
  } else {
    validateStrictVec3(
      command.pivot,
      `${path}.pivot`,
      commandIndex,
      'pivot',
      issues,
    )
  }
}

function validateCaptureSharedRig(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    CAPTURE_SHARED_RIG_FIELDS,
    path,
    commandIndex,
    issues,
  )

  validateRequiredReferenceId(command, path, commandIndex, 'rootGroupId', issues)

  if (!('exportNamespace' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.exportNamespace`,
        commandIndex,
        'exportNamespace',
        'missing exportNamespace',
      ),
    )
  } else if (
    typeof command.exportNamespace !== 'string' ||
    !isValidSharedRigName(command.exportNamespace)
  ) {
    issues.push(
      issue(
        'invalid-rig-namespace',
        `${path}.exportNamespace`,
        commandIndex,
        'exportNamespace',
        'expected an export namespace of lowercase ASCII letters, digits and underscores, starting with a letter',
      ),
    )
  }

  if ('replace' in command && typeof command.replace !== 'boolean') {
    issues.push(
      issue(
        'invalid-replace',
        `${path}.replace`,
        commandIndex,
        'replace',
        'expected a boolean replace',
      ),
    )
  }
}

function validateClearSharedRig(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CLEAR_SHARED_RIG_FIELDS, path, commandIndex, issues)
}

function validateOptionalRefList(command: Record<string, unknown>, path: string, idx: number, field: string, issues: EditDslIssue[]): void {
  if (!(''+field in command)) return
  const v = command[field]
  if (!Array.isArray(v) || v.length === 0 || v.length > 4096) {
    issues.push(issue('invalid-id', `${path}.${field}`, idx, field, `expected a nonempty id list for ${field}`)); return
  }
  v.forEach((entry, i) => validateReferenceId(entry, `${path}.${field}[${i}]`, idx, field, issues))
}
function validateOptionalFinite(command: Record<string, unknown>, path: string, idx: number, field: string, code: EditDslIssueCode, issues: EditDslIssue[]): void {
  if (!(field in command)) return
  const v = command[field]
  if (typeof v !== 'number' || !Number.isFinite(v)) issues.push(issue(code, `${path}.${field}`, idx, field, `expected a finite number for ${field}`))
}
function validateBindSkin(command: Record<string, unknown>, path: string, idx: number, issues: EditDslIssue[]): void {
  validateKnownFields(command, BIND_SKIN_FIELDS, path, idx, issues)
  validateRequiredReferenceId(command, path, idx, 'partId', issues)
  if (!('rows' in command)) { issues.push(issue('missing-field', `${path}.rows`, idx, 'rows', 'missing rows')); }
  else {
    const rows = command.rows
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_SKIN_ROWS_PER_COMMAND) {
      issues.push(issue('invalid-skin-row', `${path}.rows`, idx, 'rows', `expected 1-${MAX_SKIN_ROWS_PER_COMMAND} skin rows`))
    } else rows.forEach((row, i) => {
      const rp = `${path}.rows[${i}]`
      if (typeof row !== 'object' || row === null || Array.isArray(row)) { issues.push(issue('invalid-skin-row', rp, idx, 'rows', 'expected a skin row record')); return }
      const rec = row as Record<string, unknown>
      for (const k of Object.keys(rec)) if (!['vertexId', 'influences'].includes(k)) issues.push(issue('unknown-field', `${rp}.${k}`, idx, k, `unknown field "${k}"`))
      if (!('vertexId' in rec)) issues.push(issue('missing-field', `${rp}.vertexId`, idx, 'vertexId', 'missing vertexId')); else validateReferenceId(rec.vertexId, `${rp}.vertexId`, idx, 'vertexId', issues)
      const inf = rec.influences
      if (!Array.isArray(inf) || inf.length === 0 || inf.length > MAX_SKIN_INFLUENCES_PER_ROW) { issues.push(issue('invalid-skin-row', `${rp}.influences`, idx, 'influences', 'expected 1-32 influences')); return }
      inf.forEach((e, j) => {
        const ep = `${rp}.influences[${j}]`
        if (typeof e !== 'object' || e === null || Array.isArray(e)) { issues.push(issue('invalid-skin-row', ep, idx, 'influences', 'expected an influence record')); return }
        const er = e as Record<string, unknown>
        for (const k of Object.keys(er)) if (!['bindingName', 'weight'].includes(k)) issues.push(issue('unknown-field', `${ep}.${k}`, idx, k, `unknown field "${k}"`))
        if (typeof er.bindingName !== 'string' || er.bindingName.trim().length === 0) issues.push(issue('invalid-skin-row', `${ep}.bindingName`, idx, 'bindingName', 'expected a nonblank binding name'))
        if (typeof er.weight !== 'number' || !Number.isFinite(er.weight) || er.weight < 0) issues.push(issue('invalid-skin-row', `${ep}.weight`, idx, 'weight', 'expected a finite nonnegative weight'))
      })
    })
  }
  if ('adoptFamilyRevision' in command && typeof command.adoptFamilyRevision !== 'boolean') issues.push(issue('invalid-skin-bind', `${path}.adoptFamilyRevision`, idx, 'adoptFamilyRevision', 'expected a boolean adoptFamilyRevision'))
}
function validateSetSkinWeights(command: Record<string, unknown>, path: string, idx: number, issues: EditDslIssue[]): void {
  validateKnownFields(command, SET_SKIN_WEIGHTS_FIELDS, path, idx, issues)
  validateRequiredReferenceId(command, path, idx, 'partId', issues)
  if (!('operationId' in command)) issues.push(issue('missing-field', `${path}.operationId`, idx, 'operationId', 'missing operationId'))
  else validateStableId(command.operationId, `${path}.operationId`, idx, 'operationId', issues)
  const mode = command.mode
  if (!('mode' in command)) issues.push(issue('missing-field', `${path}.mode`, idx, 'mode', 'missing mode'))
  else if (!SKIN_WEIGHT_MODE_VALUES.includes(mode as never)) issues.push(issue('invalid-skin-weights', `${path}.mode`, idx, 'mode', 'mode must be rigid, two-joint or envelope'))
  else {
    if (mode === 'rigid' && !('bindingName' in command)) issues.push(issue('missing-field', `${path}.bindingName`, idx, 'bindingName', 'rigid mode requires bindingName'))
    if (mode === 'two-joint') {
      for (const f of ['bindingA', 'bindingB', 'weightA']) if (!(f in command)) issues.push(issue('missing-field', `${path}.${f}`, idx, f, `two-joint mode requires ${f}`))
      if ('weightA' in command && (typeof command.weightA !== 'number' || !Number.isFinite(command.weightA) || command.weightA <= 0 || command.weightA >= 1)) issues.push(issue('invalid-skin-weights', `${path}.weightA`, idx, 'weightA', 'weightA must be in (0,1)'))
    }
    if (mode === 'envelope' && !('radius' in command)) issues.push(issue('missing-field', `${path}.radius`, idx, 'radius', 'envelope mode requires radius'))
    if (mode === 'envelope' && 'radius' in command && (typeof command.radius !== 'number' || !Number.isFinite(command.radius) || command.radius <= 0)) issues.push(issue('invalid-skin-weights', `${path}.radius`, idx, 'radius', 'radius must be > 0'))
  }
  for (const f of ['bindingName', 'bindingA', 'bindingB']) if (f in command && (typeof command[f] !== 'string' || (command[f] as string).trim().length === 0)) issues.push(issue('invalid-skin-weights', `${path}.${f}`, idx, f, `expected a nonblank ${f}`))
  validateOptionalRefList(command, path, idx, 'vertexIds', issues)
  validateOptionalRefList(command, path, idx, 'lockedVertexIds', issues)
}
function validateBindProceduralChain(command: Record<string, unknown>, path: string, idx: number, issues: EditDslIssue[]): void {
  validateKnownFields(command, BIND_PROCEDURAL_CHAIN_FIELDS, path, idx, issues)
  validateRequiredReferenceId(command, path, idx, 'partId', issues)
}
function validateTransferWeights(command: Record<string, unknown>, path: string, idx: number, issues: EditDslIssue[]): void {
  validateKnownFields(command, TRANSFER_WEIGHTS_FIELDS, path, idx, issues)
  validateRequiredReferenceId(command, path, idx, 'sourcePartId', issues)
  validateRequiredReferenceId(command, path, idx, 'targetPartId', issues)
  for (const f of ['maxDistance', 'minNormalDot']) {
    if (!(f in command)) issues.push(issue('missing-field', `${path}.${f}`, idx, f, `missing ${f}`))
    else validateOptionalFinite(command, path, idx, f, 'invalid-weight-transfer', issues)
  }
  if ('maxDistance' in command && typeof command.maxDistance === 'number' && !(command.maxDistance > 0)) issues.push(issue('invalid-weight-transfer', `${path}.maxDistance`, idx, 'maxDistance', 'maxDistance must be > 0'))
  if ('minNormalDot' in command && typeof command.minNormalDot === 'number' && (command.minNormalDot < -1 || command.minNormalDot > 1)) issues.push(issue('invalid-weight-transfer', `${path}.minNormalDot`, idx, 'minNormalDot', 'minNormalDot must be in [-1,1]'))
  for (const f of ['targetVertexIds', 'sourceVertexIds', 'sourceFaceIds', 'sourceBindings', 'allowedBindings']) validateOptionalRefList(command, path, idx, f, issues)
  if ('adoptFamilyRevision' in command && typeof command.adoptFamilyRevision !== 'boolean') issues.push(issue('invalid-weight-transfer', `${path}.adoptFamilyRevision`, idx, 'adoptFamilyRevision', 'expected a boolean adoptFamilyRevision'))
}
function validateReplaceComponent(command: Record<string, unknown>, path: string, idx: number, issues: EditDslIssue[]): void {
  validateKnownFields(command, REPLACE_COMPONENT_FIELDS, path, idx, issues)
  validateRequiredReferenceId(command, path, idx, 'slotId', issues)
  validateRequiredReferenceId(command, path, idx, 'sourceRootId', issues)
  if ('sourceId' in command) validateReferenceId(command.sourceId, `${path}.sourceId`, idx, 'sourceId', issues)
  for (const f of ['sourceRevision', 'expectedSourceRevision']) if (f in command && (typeof command[f] !== 'number' || !Number.isSafeInteger(command[f]) || (command[f] as number) < 0)) issues.push(issue('invalid-component-replacement', `${path}.${f}`, idx, f, `expected a nonnegative safe integer ${f}`))
  validateOptionalFinite(command, path, idx, 'rollDegrees', 'invalid-component-replacement', issues)
  if ('offset' in command) validatePosition(command.offset, `${path}.offset`, idx, issues)
  if ('prefix' in command) validateStableId(command.prefix, `${path}.prefix`, idx, 'prefix', issues)
}
function validateExchangeWeightedModule(command: Record<string, unknown>, path: string, idx: number, issues: EditDslIssue[]): void {
  validateKnownFields(command, EXCHANGE_WEIGHTED_MODULE_FIELDS, path, idx, issues)
  validateRequiredReferenceId(command, path, idx, 'slotId', issues)
  validateRequiredReferenceId(command, path, idx, 'sourceRootId', issues)
  if ('componentId' in command) validateReferenceId(command.componentId, `${path}.componentId`, idx, 'componentId', issues)
  for (const f of ['sourceRevision', 'expectedSourceRevision']) if (f in command && (typeof command[f] !== 'number' || !Number.isSafeInteger(command[f]) || (command[f] as number) < 0)) issues.push(issue('invalid-weighted-module', `${path}.${f}`, idx, f, `expected a nonnegative safe integer ${f}`))
  if ('prefix' in command) validateStableId(command.prefix, `${path}.prefix`, idx, 'prefix', issues)
}

function validateCloseLoop(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CLOSE_LOOP_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
}

function validateRepeatNodeTracks(command: Record<string, unknown>, path: string, commandIndex: number, issues: EditDslIssue[]): void {
  validateKnownFields(command, REPEAT_NODE_TRACKS_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'sourceClipId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'clipId', issues)
  if (!Number.isSafeInteger(command.cycles) || (command.cycles as number) < 2 || (command.cycles as number) > 32) {
    issues.push(issue('invalid-command', `${path}.cycles`, commandIndex, 'cycles', 'expected a safe integer from 2 through 32'))
  }
  const ids = command.nodeIds
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 32 || ids.some(id => typeof id !== 'string' || id.trim().length === 0)) {
    issues.push(issue('invalid-node-ids', `${path}.nodeIds`, commandIndex, 'nodeIds', 'expected 1–32 non-empty node ids'))
  } else if (new Set(ids).size !== ids.length) {
    issues.push(issue('invalid-command', `${path}.nodeIds`, commandIndex, 'nodeIds', 'nodeIds must be distinct'))
  }
}

/** Exactly two distinct stored vertex ids naming one edge's endpoints. */
function validateVertexPair(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!('vertexIds' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.vertexIds`,
        commandIndex,
        'vertexIds',
        'missing vertexIds',
      ),
    )
    return
  }

  const value = command.vertexIds
  if (!Array.isArray(value) || value.length !== 2) {
    issues.push(
      issue(
        'invalid-vertex-pair',
        `${path}.vertexIds`,
        commandIndex,
        'vertexIds',
        'expected exactly two vertex ids forming one edge',
      ),
    )
    return
  }

  value.forEach((vertexId, vertexIndex) => {
    validateReferenceId(
      vertexId,
      `${path}.vertexIds[${vertexIndex}]`,
      commandIndex,
      'vertexIds',
      issues,
    )
  })

  if (
    typeof value[0] === 'string' &&
    typeof value[1] === 'string' &&
    value[0] === value[1]
  ) {
    issues.push(
      issue(
        'invalid-vertex-pair',
        `${path}.vertexIds[1]`,
        commandIndex,
        'vertexIds',
        'expected two distinct vertex ids',
      ),
    )
  }
}

/** A required finite, strictly positive number field with its own code. */
function validatePositiveNumberField(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  field: string,
  code: EditDslIssueCode,
  issues: EditDslIssue[],
): void {
  if (!(field in command)) {
    issues.push(
      issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
    )
    return
  }
  if (!isFiniteNumber(command[field]) || (command[field] as number) <= 0) {
    issues.push(
      issue(
        code,
        `${path}.${field}`,
        commandIndex,
        field,
        `expected ${field} to be a finite positive number`,
      ),
    )
  }
}

function validateSetEdgeLength(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_EDGE_LENGTH_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateVertexPair(command, path, commandIndex, issues)
  validatePositiveNumberField(command, path, commandIndex, 'length', 'invalid-edge-length', issues)
}

/** One to MAX_MOVE_VERTICES distinct stored vertex ids for `move-vertices`. */
function validateMoveVertexIds(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!('vertexIds' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.vertexIds`,
        commandIndex,
        'vertexIds',
        'missing vertexIds',
      ),
    )
    return
  }

  const value = command.vertexIds
  if (!Array.isArray(value) || value.length === 0) {
    issues.push(
      issue(
        'invalid-vertex-ids',
        `${path}.vertexIds`,
        commandIndex,
        'vertexIds',
        'expected a nonempty array of stored vertex id strings',
      ),
    )
    return
  }
  if (value.length > MAX_MOVE_VERTICES) {
    issues.push(
      issue(
        'invalid-vertex-ids',
        `${path}.vertexIds`,
        commandIndex,
        'vertexIds',
        `expected at most ${MAX_MOVE_VERTICES} vertex ids, received ${value.length}`,
      ),
    )
    return
  }

  const seen = new Set<string>()
  value.forEach((vertexId, vertexIndex) => {
    validateReferenceId(
      vertexId,
      `${path}.vertexIds[${vertexIndex}]`,
      commandIndex,
      'vertexIds',
      issues,
    )
    if (typeof vertexId === 'string') {
      if (seen.has(vertexId)) {
        issues.push(
          issue(
            'invalid-vertex-ids',
            `${path}.vertexIds[${vertexIndex}]`,
            commandIndex,
            'vertexIds',
            `duplicate vertex id "${vertexId}"`,
          ),
        )
      }
      seen.add(vertexId)
    }
  })
}

/** Exact finite `{ x, y, z }` part-local delta for `move-vertices`. */
function validateMoveDelta(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!('delta' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.delta`,
        commandIndex,
        'delta',
        'missing delta',
      ),
    )
    return
  }

  const value = command.delta
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-delta',
        `${path}.delta`,
        commandIndex,
        'delta',
        'expected a { x, y, z } delta object',
      ),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['x', 'y', 'z'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.delta.${key}`,
          commandIndex,
          'delta',
          `unknown field "${key}"`,
        ),
      )
    }
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      issues.push(
        issue(
          'invalid-delta',
          `${path}.delta.${axis}`,
          commandIndex,
          'delta',
          `expected delta.${axis} to be a finite number`,
        ),
      )
    }
  }
}

function validateMoveVertices(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, MOVE_VERTICES_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateMoveVertexIds(command, path, commandIndex, issues)
  validateMoveDelta(command, path, commandIndex, issues)
}

function validateDistributeDetails(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DISTRIBUTE_DETAILS_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('idPrefix' in command)) {
    issues.push(
      issue('missing-field', `${path}.idPrefix`, commandIndex, 'idPrefix', 'missing idPrefix'),
    )
  } else {
    validateStableId(command.idPrefix, `${path}.idPrefix`, commandIndex, 'idPrefix', issues)
  }

  const hasFaceIds = 'faceIds' in command
  const hasSelector = 'selector' in command
  if (hasFaceIds && hasSelector) {
    issues.push(
      issue(
        'invalid-face-reference',
        `${path}.selector`,
        commandIndex,
        'selector',
        'selector is mutually exclusive with faceIds; supply exactly one target mode',
      ),
    )
  } else if (hasSelector) {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  } else if (hasFaceIds) {
    const faceIds = command.faceIds
    if (!Array.isArray(faceIds) || faceIds.length < 1 || faceIds.length > MAX_DISTRIBUTE_FACES) {
      issues.push(
        issue(
          'invalid-count',
          `${path}.faceIds`,
          commandIndex,
          'faceIds',
          `expected between 1 and ${MAX_DISTRIBUTE_FACES} face ids`,
        ),
      )
    } else {
      const seen = new Set<string>()
      faceIds.forEach((faceId, faceIndex) => {
        validateReferenceId(faceId, `${path}.faceIds[${faceIndex}]`, commandIndex, 'faceIds', issues)
        if (typeof faceId === 'string') {
          if (seen.has(faceId)) {
            issues.push(
              issue(
                'duplicate-id',
                `${path}.faceIds[${faceIndex}]`,
                commandIndex,
                'faceIds',
                `duplicate face id "${faceId}"`,
              ),
            )
          }
          seen.add(faceId)
        }
      })
    }
  } else {
    issues.push(
      issue('missing-field', `${path}.faceIds`, commandIndex, 'faceIds', 'missing faceIds'),
    )
  }

  if (!('seed' in command)) {
    issues.push(
      issue('missing-field', `${path}.seed`, commandIndex, 'seed', 'missing seed'),
    )
  } else if (
    !Number.isSafeInteger(command.seed) ||
    (command.seed as number) < 0 ||
    (command.seed as number) > MAX_SCATTER_SEED
  ) {
    issues.push(
      issue(
        'invalid-seed',
        `${path}.seed`,
        commandIndex,
        'seed',
        `expected a safe integer seed in the 0-${MAX_SCATTER_SEED} range`,
      ),
    )
  }

  if (!('count' in command)) {
    issues.push(
      issue('missing-field', `${path}.count`, commandIndex, 'count', 'missing count'),
    )
  } else if (
    !Number.isSafeInteger(command.count) ||
    (command.count as number) < MIN_EXPANSION_STEPS ||
    (command.count as number) > MAX_EXPANSION_STEPS_PER_COMMAND
  ) {
    issues.push(
      issue(
        'invalid-count',
        `${path}.count`,
        commandIndex,
        'count',
        `expected a safe integer count in the ${MIN_EXPANSION_STEPS}-${MAX_EXPANSION_STEPS_PER_COMMAND} range`,
      ),
    )
  }

  if ('minSeparation' in command) {
    const minSeparation = command.minSeparation
    if (
      typeof minSeparation !== 'number' ||
      !Number.isFinite(minSeparation) ||
      minSeparation < 0
    ) {
      issues.push(
        issue(
          'invalid-separation',
          `${path}.minSeparation`,
          commandIndex,
          'minSeparation',
          'expected a finite nonnegative minSeparation',
        ),
      )
    }
  }

  if ('alignToNormal' in command && typeof command.alignToNormal !== 'boolean') {
    issues.push(
      issue(
        'invalid-separation',
        `${path}.alignToNormal`,
        commandIndex,
        'alignToNormal',
        'expected a boolean alignToNormal',
      ),
    )
  }

  if ('scaleRange' in command) {
    validateScatterScalarRange(
      command.scaleRange,
      `${path}.scaleRange`,
      commandIndex,
      'scaleRange',
      'invalid-scale-range',
      (min, max) =>
        min > 0 && min <= max ? null : 'expected 0 < min <= max',
      issues,
    )
  }
}

function validateDetailPreset(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DETAIL_PRESET_FIELDS, path, commandIndex, issues)

  if (!('preset' in command)) {
    issues.push(
      issue('missing-field', `${path}.preset`, commandIndex, 'preset', 'missing preset'),
    )
  } else if (
    typeof command.preset !== 'string' ||
    !DETAIL_PRESET_VALUES.includes(command.preset as DetailPresetKind)
  ) {
    issues.push(
      issue(
        'invalid-preset',
        `${path}.preset`,
        commandIndex,
        'preset',
        `expected one of ${DETAIL_PRESET_VALUES.join(', ')}`,
      ),
    )
  }

  for (const field of ['groupId', 'idPrefix'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else {
      validateStableId(command[field], `${path}.${field}`, commandIndex, field, issues)
    }
  }

  if ('groupName' in command) {
    const groupName = command.groupName
    if (
      typeof groupName !== 'string' ||
      groupName.trim().length === 0 ||
      [...groupName].length > 120
    ) {
      issues.push(
        issue(
          'invalid-name',
          `${path}.groupName`,
          commandIndex,
          'groupName',
          'expected a nonblank groupName of at most 120 code points',
        ),
      )
    }
  }

  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  const hasFaceIds = 'faceIds' in command
  const hasSelector = 'selector' in command
  if (hasFaceIds && hasSelector) {
    issues.push(
      issue(
        'invalid-face-reference',
        `${path}.selector`,
        commandIndex,
        'selector',
        'selector is mutually exclusive with faceIds; supply exactly one target mode',
      ),
    )
  } else if (hasSelector) {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  } else if (hasFaceIds) {
    const faceIds = command.faceIds
    if (!Array.isArray(faceIds) || faceIds.length < 1 || faceIds.length > MAX_DISTRIBUTE_FACES) {
      issues.push(
        issue(
          'invalid-count',
          `${path}.faceIds`,
          commandIndex,
          'faceIds',
          `expected between 1 and ${MAX_DISTRIBUTE_FACES} face ids`,
        ),
      )
    } else {
      const seen = new Set<string>()
      faceIds.forEach((faceId, faceIndex) => {
        validateReferenceId(faceId, `${path}.faceIds[${faceIndex}]`, commandIndex, 'faceIds', issues)
        if (typeof faceId === 'string') {
          if (seen.has(faceId)) {
            issues.push(
              issue(
                'duplicate-id',
                `${path}.faceIds[${faceIndex}]`,
                commandIndex,
                'faceIds',
                `duplicate face id "${faceId}"`,
              ),
            )
          }
          seen.add(faceId)
        }
      })
    }
  } else {
    issues.push(
      issue('missing-field', `${path}.faceIds`, commandIndex, 'faceIds', 'missing faceIds'),
    )
  }

  if (!('seed' in command)) {
    issues.push(
      issue('missing-field', `${path}.seed`, commandIndex, 'seed', 'missing seed'),
    )
  } else if (
    !Number.isSafeInteger(command.seed) ||
    (command.seed as number) < 0 ||
    (command.seed as number) > MAX_SCATTER_SEED
  ) {
    issues.push(
      issue(
        'invalid-seed',
        `${path}.seed`,
        commandIndex,
        'seed',
        `expected a safe integer seed in the 0-${MAX_SCATTER_SEED} range`,
      ),
    )
  }

  if (!('density' in command)) {
    issues.push(
      issue('missing-field', `${path}.density`, commandIndex, 'density', 'missing density'),
    )
  } else if (
    typeof command.density !== 'number' ||
    !Number.isFinite(command.density) ||
    command.density < 0.000001 ||
    command.density > MAX_DETAIL_DENSITY
  ) {
    issues.push(
      issue(
        'invalid-density',
        `${path}.density`,
        commandIndex,
        'density',
        `expected a finite density in the [0.000001, ${MAX_DETAIL_DENSITY}] range`,
      ),
    )
  }

  if ('clearance' in command) {
    const clearance = command.clearance
    if (
      typeof clearance !== 'number' ||
      !Number.isFinite(clearance) ||
      clearance < 0
    ) {
      issues.push(
        issue(
          'invalid-separation',
          `${path}.clearance`,
          commandIndex,
          'clearance',
          'expected a finite nonnegative clearance',
        ),
      )
    }
  }

  if ('maxCount' in command) {
    const maxCount = command.maxCount
    if (
      !Number.isSafeInteger(maxCount) ||
      (maxCount as number) < 1 ||
      (maxCount as number) > MAX_DETAIL_PRESET_COPIES
    ) {
      issues.push(
        issue(
          'invalid-count',
          `${path}.maxCount`,
          commandIndex,
          'maxCount',
          `expected a safe integer maxCount in the 1-${MAX_DETAIL_PRESET_COPIES} range`,
        ),
      )
    }
  }

  if ('scale' in command) {
    const scale = command.scale
    if (
      typeof scale !== 'number' ||
      !Number.isFinite(scale) ||
      scale < 0.001 ||
      scale > 1000
    ) {
      issues.push(
        issue(
          'invalid-dimensions',
          `${path}.scale`,
          commandIndex,
          'scale',
          'expected a finite scale in the 0.001-1000 range',
        ),
      )
    }
  }

  if ('keepOuts' in command) {
    const keepOuts = command.keepOuts
    if (!Array.isArray(keepOuts)) {
      issues.push(
        issue(
          'invalid-bounds',
          `${path}.keepOuts`,
          commandIndex,
          'keepOuts',
          'expected a list of { min, max } keep-out boxes',
        ),
      )
    } else {
      if (keepOuts.length > MAX_DETAIL_KEEP_OUTS) {
        issues.push(
          issue(
            'invalid-bounds',
            `${path}.keepOuts`,
            commandIndex,
            'keepOuts',
            `expected at most ${MAX_DETAIL_KEEP_OUTS} keep-out boxes, received ${keepOuts.length}`,
          ),
        )
      }
      keepOuts.forEach((keepOut, keepOutIndex) => {
        validateScatterVec3Box(
          keepOut,
          `${path}.keepOuts[${keepOutIndex}]`,
          commandIndex,
          'keepOuts',
          issues,
        )
      })
    }
  }

  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
}

function validateConnectPoints(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CONNECT_POINTS_FIELDS, path, commandIndex, issues)

  if (!('primitive' in command)) {
    issues.push(
      issue('missing-field', `${path}.primitive`, commandIndex, 'primitive', 'missing primitive'),
    )
  } else if (
    typeof command.primitive !== 'string' ||
    !CONNECT_PRIMITIVE_KINDS.includes(command.primitive as ConnectPrimitiveKind)
  ) {
    issues.push(
      issue(
        'unknown-primitive',
        `${path}.primitive`,
        commandIndex,
        'primitive',
        'expected "box" or "cylinder"',
      ),
    )
  }

  if ('partId' in command) {
    validateStableId(command.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }
  for (const field of ['from', 'to'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else {
      validateStrictVec3(command[field], `${path}.${field}`, commandIndex, field, issues)
    }
  }

  if (!('size' in command)) {
    issues.push(
      issue('missing-field', `${path}.size`, commandIndex, 'size', 'missing size'),
    )
  } else if (
    typeof command.size !== 'number' ||
    !Number.isFinite(command.size) ||
    command.size <= 0
  ) {
    issues.push(
      issue(
        'invalid-dimensions',
        `${path}.size`,
        commandIndex,
        'size',
        'expected size to be a finite positive number',
      ),
    )
  }

  if ('segments' in command) {
    const validValue =
      command.segments === 8 || command.segments === 16 || command.segments === 32
    if (!validValue || command.primitive !== 'cylinder') {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          'expected segments 8, 16 or 32 on a cylinder only',
        ),
      )
    }
  }

  if ('parentGroupId' in command && command.parentGroupId !== null) {
    validateReferenceId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues)
  }
}

function validateBendPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, BEND_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  const validateAxisField = (field: 'axis' | 'transverseAxis'): void => {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else if (
      typeof command[field] !== 'string' ||
      !EDIT_AXES.includes(command[field] as EditAxis)
    ) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.${field}`,
          commandIndex,
          field,
          'expected "x", "y" or "z"',
        ),
      )
    }
  }
  validateAxisField('axis')
  validateAxisField('transverseAxis')
  if (
    typeof command.axis === 'string' &&
    command.axis === command.transverseAxis &&
    EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.transverseAxis`,
        commandIndex,
        'transverseAxis',
        'transverseAxis must differ from axis',
      ),
    )
  }

  if (!('angleDegrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.angleDegrees`,
        commandIndex,
        'angleDegrees',
        'missing angleDegrees',
      ),
    )
  } else if (
    typeof command.angleDegrees !== 'number' ||
    !Number.isFinite(command.angleDegrees) ||
    Math.abs(command.angleDegrees) > 180
  ) {
    issues.push(
      issue(
        'invalid-bend-angle',
        `${path}.angleDegrees`,
        commandIndex,
        'angleDegrees',
        'expected a finite angleDegrees with absolute value at most 180',
      ),
    )
  }
}

/** Structural check of one taper scale pair at an indexed path. */
function validateTaperScalePair(
  value: unknown,
  pairPath: string,
  commandIndex: number,
  issues: EditDslIssue[],
): boolean {
  if (!Array.isArray(value) || value.length !== 2) {
    issues.push(
      issue(
        'invalid-taper-profile',
        pairPath,
        commandIndex,
        'profile',
        'expected a transverse scale pair [a, b]',
      ),
    )
    return false
  }
  let valid = true
  value.forEach((component, componentIndex) => {
    if (!isFiniteNumber(component)) {
      issues.push(
        issue(
          'invalid-taper-profile',
          `${pairPath}[${componentIndex}]`,
          commandIndex,
          'profile',
          'taper scale components must be finite numbers',
        ),
      )
      valid = false
    }
  })
  return valid
}

/**
 * Structural validation of the profile-form knot list, followed by the
 * shared pure semantic check (count, endpoints, ordering, positivity,
 * bezier handles) when the structure is usable.
 */
function validateTaperProfileField(
  raw: unknown,
  path: string,
  commandIndex: number,
  interpolation: TaperPartInterpolationMode,
  issues: EditDslIssue[],
): void {
  const profilePath = `${path}.profile`
  if (!Array.isArray(raw)) {
    issues.push(
      issue(
        'invalid-taper-profile',
        profilePath,
        commandIndex,
        'profile',
        'expected profile to be an array of {t, scale} knots',
      ),
    )
    return
  }
  let structural = true
  const knots: TaperProfileKnot[] = []
  raw.forEach((knot, knotIndex) => {
    const knotPath = `${profilePath}[${knotIndex}]`
    if (!isRecord(knot)) {
      issues.push(
        issue(
          'invalid-taper-profile',
          knotPath,
          commandIndex,
          'profile',
          'expected a {t, scale} profile knot object',
        ),
      )
      structural = false
      return
    }
    for (const key of Object.keys(knot)) {
      if (!['t', 'scale', 'in', 'out'].includes(key)) {
        issues.push(
          issue(
            'invalid-taper-profile',
            `${knotPath}.${key}`,
            commandIndex,
            'profile',
            `unknown field "${key}"`,
          ),
        )
        structural = false
      }
    }
    if (!isFiniteNumber(knot.t)) {
      issues.push(
        issue(
          'invalid-taper-profile',
          `${knotPath}.t`,
          commandIndex,
          'profile',
          'profile knot t must be a finite number in [0, 1]',
        ),
      )
      structural = false
    }
    let pairOk = true
    if (!('scale' in knot)) {
      issues.push(
        issue(
          'invalid-taper-profile',
          `${knotPath}.scale`,
          commandIndex,
          'profile',
          'missing profile knot scale pair',
        ),
      )
      structural = false
      pairOk = false
    } else if (!validateTaperScalePair(knot.scale, `${knotPath}.scale`, commandIndex, issues)) {
      structural = false
      pairOk = false
    }
    for (const handle of ['in', 'out'] as const) {
      if (handle in knot && !validateTaperScalePair(knot[handle], `${knotPath}.${handle}`, commandIndex, issues)) {
        structural = false
        pairOk = false
      }
    }
    if (pairOk && isFiniteNumber(knot.t)) {
      knots.push({
        t: knot.t,
        scale: knot.scale as [number, number],
        ...(knot.in === undefined ? {} : { in: knot.in as [number, number] }),
        ...(knot.out === undefined ? {} : { out: knot.out as [number, number] }),
      })
    }
  })
  if (!structural) return
  const found = validateTaperProfile(knots, interpolation)
  if (found) {
    issues.push(
      issue('invalid-taper-profile', `${path}.${found.path}`, commandIndex, 'profile', found.message),
    )
  }
}

/** Structural validation of the shared falloff region, then the pure check. */
function validateTaperRegionField(
  raw: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  const regionPath = `${path}.region`
  if (!isRecord(raw)) {
    issues.push(
      issue(
        'invalid-taper-region',
        regionPath,
        commandIndex,
        'region',
        'expected region to be an {axis, min, max, falloff} object',
      ),
    )
    return
  }
  let structural = true
  for (const key of Object.keys(raw)) {
    if (!['axis', 'min', 'max', 'falloff'].includes(key)) {
      issues.push(
        issue(
          'invalid-taper-region',
          `${regionPath}.${key}`,
          commandIndex,
          'region',
          `unknown field "${key}"`,
        ),
      )
      structural = false
    }
  }
  if (typeof raw.axis !== 'string' || !EDIT_AXES.includes(raw.axis as EditAxis)) {
    issues.push(
      issue(
        'invalid-taper-region',
        `${regionPath}.axis`,
        commandIndex,
        'region',
        'expected region axis to be "x", "y" or "z"',
      ),
    )
    structural = false
  }
  if (!isFiniteNumber(raw.min)) {
    issues.push(
      issue(
        'invalid-taper-region',
        `${regionPath}.min`,
        commandIndex,
        'region',
        'region min must be a finite number',
      ),
    )
    structural = false
  }
  if (!isFiniteNumber(raw.max)) {
    issues.push(
      issue(
        'invalid-taper-region',
        `${regionPath}.max`,
        commandIndex,
        'region',
        'region max must be a finite number',
      ),
    )
    structural = false
  }
  if ('falloff' in raw && !isFiniteNumber(raw.falloff)) {
    issues.push(
      issue(
        'invalid-taper-region',
        `${regionPath}.falloff`,
        commandIndex,
        'region',
        'region falloff must be a finite number',
      ),
    )
    structural = false
  }
  if (!structural) return
  const region: TaperRegion = {
    axis: raw.axis as EditAxis,
    min: raw.min as number,
    max: raw.max as number,
    ...(raw.falloff === undefined ? {} : { falloff: raw.falloff as number }),
  }
  const found = validateTaperRegion(region)
  if (found) {
    issues.push(
      issue('invalid-taper-region', `${path}.${found.path}`, commandIndex, 'region', found.message),
    )
  }
}

/** Shared falloff region validation for `twist-part`, remapped to its code. */
function validateTwistRegionField(
  raw: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  const local: EditDslIssue[] = []
  validateTaperRegionField(raw, path, commandIndex, local)
  for (const found of local) {
    issues.push(
      found.code === 'invalid-taper-region'
        ? { ...found, code: 'invalid-twist-region' }
        : found,
    )
  }
}

function validateTwistPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, TWIST_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected "x", "y" or "z"',
      ),
    )
  }

  if (!('angleDegrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.angleDegrees`,
        commandIndex,
        'angleDegrees',
        'missing angleDegrees',
      ),
    )
  } else {
    const found = validateTwistAngle(command.angleDegrees as number)
    if (found) {
      issues.push(
        issue(
          'invalid-twist-angle',
          `${path}.angleDegrees`,
          commandIndex,
          'angleDegrees',
          found.message,
        ),
      )
    }
  }

  if ('region' in command) {
    validateTwistRegionField(command.region, path, commandIndex, issues)
  }
}

/** Shared falloff region validation for `shear-part`, remapped to its code. */
function validateShearRegionField(
  raw: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  const local: EditDslIssue[] = []
  validateTaperRegionField(raw, path, commandIndex, local)
  for (const found of local) {
    issues.push(
      found.code === 'invalid-taper-region'
        ? { ...found, code: 'invalid-shear-region' }
        : found,
    )
  }
}

function validateShearPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SHEAR_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  const validateAxisField = (field: 'axis' | 'transverseAxis'): void => {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else if (
      typeof command[field] !== 'string' ||
      !EDIT_AXES.includes(command[field] as EditAxis)
    ) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.${field}`,
          commandIndex,
          field,
          'expected "x", "y" or "z"',
        ),
      )
    }
  }
  validateAxisField('axis')
  validateAxisField('transverseAxis')
  if (
    typeof command.axis === 'string' &&
    command.axis === command.transverseAxis &&
    EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.transverseAxis`,
        commandIndex,
        'transverseAxis',
        'transverseAxis must differ from axis',
      ),
    )
  }

  if (!('factor' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.factor`,
        commandIndex,
        'factor',
        'missing factor',
      ),
    )
  } else {
    const found = validateShearFactor(command.factor as number)
    if (found) {
      issues.push(
        issue(
          'invalid-shear-factor',
          `${path}.factor`,
          commandIndex,
          'factor',
          found.message,
        ),
      )
    }
  }

  if ('region' in command) {
    validateShearRegionField(command.region, path, commandIndex, issues)
  }
}

/** Shared falloff region validation for `smooth-part`, remapped to its code. */
function validateSmoothRegionField(
  raw: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  const local: EditDslIssue[] = []
  validateTaperRegionField(raw, path, commandIndex, local)
  for (const found of local) {
    issues.push(
      found.code === 'invalid-taper-region'
        ? { ...found, code: 'invalid-smooth-region' }
        : found,
    )
  }
}

function validateSmoothPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SMOOTH_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('iterations' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.iterations`,
        commandIndex,
        'iterations',
        'missing iterations',
      ),
    )
  } else {
    const found = validateSmoothIterations(command.iterations as number)
    if (found) {
      issues.push(
        issue(
          'invalid-smooth-iterations',
          `${path}.iterations`,
          commandIndex,
          'iterations',
          found.message,
        ),
      )
    }
  }

  if (!('strength' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.strength`,
        commandIndex,
        'strength',
        'missing strength',
      ),
    )
  } else {
    const found = validateSmoothStrength(command.strength as number)
    if (found) {
      issues.push(
        issue(
          'invalid-smooth-strength',
          `${path}.strength`,
          commandIndex,
          'strength',
          found.message,
        ),
      )
    }
  }

  if ('region' in command) {
    validateSmoothRegionField(command.region, path, commandIndex, issues)
  }
}

/** Shared falloff region validation for `displace-part`, remapped to its code. */
function validateDisplaceRegionField(
  raw: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  const local: EditDslIssue[] = []
  validateTaperRegionField(raw, path, commandIndex, local)
  for (const found of local) {
    issues.push(
      found.code === 'invalid-taper-region'
        ? { ...found, code: 'invalid-displace-region' }
        : found,
    )
  }
}

function validateDisplacePart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DISPLACE_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('seed' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.seed`,
        commandIndex,
        'seed',
        'missing seed',
      ),
    )
  } else {
    const found = validateDisplaceSeed(command.seed as number)
    if (found) {
      issues.push(
        issue(
          'invalid-displace-seed',
          `${path}.seed`,
          commandIndex,
          'seed',
          found.message,
        ),
      )
    }
  }

  if (!('amplitude' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.amplitude`,
        commandIndex,
        'amplitude',
        'missing amplitude',
      ),
    )
  } else {
    const found = validateDisplaceAmplitude(command.amplitude as number)
    if (found) {
      issues.push(
        issue(
          'invalid-displace-amplitude',
          `${path}.amplitude`,
          commandIndex,
          'amplitude',
          found.message,
        ),
      )
    }
  }

  if ('region' in command) {
    validateDisplaceRegionField(command.region, path, commandIndex, issues)
  }
}

function validateSubdividePart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SUBDIVIDE_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected "x", "y" or "z"',
      ),
    )
  }

  if (!('segments' in command)) {
    issues.push(
      issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'),
    )
  } else {
    const found = validateSubdivideSegments(command.segments as number)
    if (found) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          found.message,
        ),
      )
    }
  }
}

function validateShellPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SHELL_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('thickness' in command)) {
    issues.push(
      issue('missing-field', `${path}.thickness`, commandIndex, 'thickness', 'missing thickness'),
    )
  } else {
    const found = validateShellThickness(command.thickness as number)
    if (found) {
      issues.push(
        issue(
          'invalid-thickness',
          `${path}.thickness`,
          commandIndex,
          'thickness',
          found.message,
        ),
      )
    }
  }
}

function validateConformPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CONFORM_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'targetPartId', issues)

  if (
    typeof command.partId === 'string' &&
    command.partId === command.targetPartId
  ) {
    issues.push(
      issue(
        'invalid-target',
        `${path}.targetPartId`,
        commandIndex,
        'targetPartId',
        'targetPartId must differ from partId',
      ),
    )
  }

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected "x", "y" or "z"',
      ),
    )
  }

  if (!('direction' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.direction`,
        commandIndex,
        'direction',
        'missing direction',
      ),
    )
  } else {
    const found = validateConformDirection(command.direction as number)
    if (found) {
      issues.push(
        issue(
          'invalid-direction',
          `${path}.direction`,
          commandIndex,
          'direction',
          found.message,
        ),
      )
    }
  }

  if (!('maxDistance' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.maxDistance`,
        commandIndex,
        'maxDistance',
        'missing maxDistance',
      ),
    )
  } else {
    const found = validateConformMaxDistance(command.maxDistance as number)
    if (found) {
      issues.push(
        issue(
          'invalid-max-distance',
          `${path}.maxDistance`,
          commandIndex,
          'maxDistance',
          found.message,
        ),
      )
    }
  }
}

/** One bridge loop: 3..32 distinct stored vertex ids (M08 shape). */
function validateBridgeLoopList(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  field: 'loopA' | 'loopB',
  issues: EditDslIssue[],
): void {
  if (!(field in command)) {
    issues.push(
      issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
    )
    return
  }
  const value = command[field]
  if (
    !Array.isArray(value) ||
    value.length < MIN_BRIDGE_LOOP ||
    value.length > MAX_BRIDGE_LOOP
  ) {
    issues.push(
      issue(
        'invalid-vertex-ids',
        `${path}.${field}`,
        commandIndex,
        field,
        `expected ${field} to hold ${MIN_BRIDGE_LOOP}..${MAX_BRIDGE_LOOP} vertex ids`,
      ),
    )
    return
  }
  const seen = new Set<string>()
  value.forEach((vertexId, vertexIndex) => {
    validateReferenceId(
      vertexId,
      `${path}.${field}[${vertexIndex}]`,
      commandIndex,
      field,
      issues,
    )
    if (typeof vertexId === 'string') {
      if (seen.has(vertexId)) {
        issues.push(
          issue(
            'invalid-vertex-ids',
            `${path}.${field}[${vertexIndex}]`,
            commandIndex,
            field,
            `duplicate vertex id "${vertexId}"`,
          ),
        )
      }
      seen.add(vertexId)
    }
  })
}

function validateBridgeLoopsCommand(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, BRIDGE_LOOPS_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateBridgeLoopList(command, path, commandIndex, 'loopA', issues)
  validateBridgeLoopList(command, path, commandIndex, 'loopB', issues)
  if (
    Array.isArray(command.loopA) &&
    Array.isArray(command.loopB) &&
    command.loopA.length >= MIN_BRIDGE_LOOP &&
    command.loopB.length >= MIN_BRIDGE_LOOP &&
    command.loopA.length !== command.loopB.length
  ) {
    issues.push(
      issue(
        'invalid-vertex-ids',
        `${path}.loopB`,
        commandIndex,
        'loopB',
        `loopB must have the same length as loopA (${command.loopA.length})`,
      ),
    )
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
}

function validateTaperPart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, TAPER_PART_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected "x", "y" or "z"',
      ),
    )
  }

  if ('profile' in command) {
    // Profile form (M01): legacy factors must not be mixed in.
    for (const field of ['startFactor', 'endFactor'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'invalid-taper-form',
            `${path}.${field}`,
            commandIndex,
            field,
            `${field} belongs to the legacy taper form and must not be combined with profile`,
          ),
        )
      }
    }
    let interpolation: TaperPartInterpolationMode = 'linear'
    if ('interpolation' in command) {
      if (
        typeof command.interpolation !== 'string' ||
        !(TAPER_PART_INTERPOLATION_VALUES as readonly string[]).includes(command.interpolation)
      ) {
        issues.push(
          issue(
            'invalid-taper-interpolation',
            `${path}.interpolation`,
            commandIndex,
            'interpolation',
            `expected interpolation to be one of ${TAPER_PART_INTERPOLATION_VALUES.join(', ')}`,
          ),
        )
      } else {
        interpolation = command.interpolation as TaperPartInterpolationMode
      }
    }
    validateTaperProfileField(command.profile, path, commandIndex, interpolation, issues)
    if ('region' in command) {
      validateTaperRegionField(command.region, path, commandIndex, issues)
    }
    return
  }

  // Legacy form (G02), unchanged.
  for (const field of ['startFactor', 'endFactor'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else if (
      typeof command[field] !== 'number' ||
      !Number.isFinite(command[field]) ||
      (command[field] as number) <= 0
    ) {
      issues.push(
        issue(
          'invalid-taper-factor',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a finite positive number`,
        ),
      )
    }
  }
  for (const field of ['interpolation', 'region'] as const) {
    if (field in command) {
      issues.push(
        issue(
          'invalid-taper-form',
          `${path}.${field}`,
          commandIndex,
          field,
          `${field} belongs to the profile taper form and requires profile`,
        ),
      )
    }
  }
}

function validateRandomizeVertices(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, RANDOMIZE_VERTICES_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('seed' in command)) {
    issues.push(
      issue('missing-field', `${path}.seed`, commandIndex, 'seed', 'missing seed'),
    )
  } else if (
    !Number.isSafeInteger(command.seed) ||
    (command.seed as number) < 0 ||
    (command.seed as number) > MAX_SCATTER_SEED
  ) {
    issues.push(
      issue(
        'invalid-seed',
        `${path}.seed`,
        commandIndex,
        'seed',
        `expected a safe integer seed in the 0-${MAX_SCATTER_SEED} range`,
      ),
    )
  }

  if (!('amplitudes' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.amplitudes`,
        commandIndex,
        'amplitudes',
        'missing amplitudes',
      ),
    )
  } else if (!isRecord(command.amplitudes)) {
    issues.push(
      issue(
        'invalid-amplitude',
        `${path}.amplitudes`,
        commandIndex,
        'amplitudes',
        'expected an { x, y, z } amplitudes object',
      ),
    )
  } else {
    const amplitudes = command.amplitudes
    for (const key of Object.keys(amplitudes)) {
      if (!['x', 'y', 'z'].includes(key)) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.amplitudes.${key}`,
            commandIndex,
            'amplitudes',
            `unknown field "${key}"`,
          ),
        )
      }
    }
    for (const axis of ['x', 'y', 'z'] as const) {
      const value = amplitudes[axis]
      if (!isFiniteNumber(value) || value < 0) {
        issues.push(
          issue(
            'invalid-amplitude',
            `${path}.amplitudes.${axis}`,
            commandIndex,
            'amplitudes',
            `expected amplitudes.${axis} to be a finite nonnegative number`,
          ),
        )
      }
    }
  }

  if ('pinnedVertexIds' in command) {
    const value = command.pinnedVertexIds
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MOVE_VERTICES) {
      issues.push(
        issue(
          'invalid-vertex-ids',
          `${path}.pinnedVertexIds`,
          commandIndex,
          'pinnedVertexIds',
          `expected 1-${MAX_MOVE_VERTICES} distinct stored vertex id strings`,
        ),
      )
    } else {
      const seen = new Set<string>()
      value.forEach((vertexId, vertexIndex) => {
        validateReferenceId(
          vertexId,
          `${path}.pinnedVertexIds[${vertexIndex}]`,
          commandIndex,
          'pinnedVertexIds',
          issues,
        )
        if (typeof vertexId === 'string') {
          if (seen.has(vertexId)) {
            issues.push(
              issue(
                'invalid-vertex-ids',
                `${path}.pinnedVertexIds[${vertexIndex}]`,
                commandIndex,
                'pinnedVertexIds',
                `duplicate vertex id "${vertexId}"`,
              ),
            )
          }
          seen.add(vertexId)
        }
      })
    }
  }
}

function validatePullFace(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PULL_FACE_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'faceId', issues)

  if (!('distance' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.distance`,
        commandIndex,
        'distance',
        'missing distance',
      ),
    )
  } else if (!isFiniteNumber(command.distance) || command.distance === 0) {
    issues.push(
      issue(
        'invalid-distance',
        `${path}.distance`,
        commandIndex,
        'distance',
        'expected distance to be a finite nonzero number',
      ),
    )
  }
}

function validateInsetFace(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, INSET_FACE_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'faceId', issues)
}

function validateAlignParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ALIGN_PARTS_FIELDS, path, commandIndex, issues)

  if (!('partIds' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.partIds`,
        commandIndex,
        'partIds',
        'missing partIds',
      ),
    )
  } else if (!Array.isArray(command.partIds)) {
    issues.push(
      issue(
        'invalid-part-ids',
        `${path}.partIds`,
        commandIndex,
        'partIds',
        'expected an array of stored part id strings',
      ),
    )
  } else {
    const value = command.partIds
    if (value.length < 2) {
      issues.push(
        issue(
          'invalid-part-ids',
          `${path}.partIds`,
          commandIndex,
          'partIds',
          'expected at least two part ids',
        ),
      )
    } else if (value.length > MAX_ALIGN_PARTS) {
      issues.push(
        issue(
          'invalid-part-ids',
          `${path}.partIds`,
          commandIndex,
          'partIds',
          `expected at most ${MAX_ALIGN_PARTS} part ids, received ${value.length}`,
        ),
      )
    }
    const seen = new Set<string>()
    value.forEach((partId, partIndex) => {
      validateReferenceId(
        partId,
        `${path}.partIds[${partIndex}]`,
        commandIndex,
        'partIds',
        issues,
      )
      if (typeof partId === 'string') {
        if (seen.has(partId)) {
          issues.push(
            issue(
              'invalid-part-ids',
              `${path}.partIds[${partIndex}]`,
              commandIndex,
              'partIds',
              `duplicate part id "${partId}"`,
            ),
          )
        }
        seen.add(partId)
      }
    })
  }

  validateRequiredReferenceId(command, path, commandIndex, 'anchorId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }
}

function validateSetDimensions(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_DIMENSIONS_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('dimensions' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.dimensions`,
        commandIndex,
        'dimensions',
        'missing dimensions',
      ),
    )
    return
  }

  const value = command.dimensions
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-dimensions',
        `${path}.dimensions`,
        commandIndex,
        'dimensions',
        'expected a { x?, y?, z? } dimensions object',
      ),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['x', 'y', 'z'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.dimensions.${key}`,
          commandIndex,
          'dimensions',
          `unknown field "${key}"`,
        ),
      )
    }
  }

  if (!('x' in value) && !('y' in value) && !('z' in value)) {
    issues.push(
      issue(
        'invalid-dimensions',
        `${path}.dimensions`,
        commandIndex,
        'dimensions',
        'expected at least one of dimensions.x, dimensions.y or dimensions.z',
      ),
    )
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!(axis in value)) {
      continue
    }
    if (!isFiniteNumber(value[axis]) || value[axis] <= 0) {
      issues.push(
        issue(
          'invalid-dimensions',
          `${path}.dimensions.${axis}`,
          commandIndex,
          'dimensions',
          `expected dimensions.${axis} to be a finite positive number`,
        ),
      )
    }
  }
}

function validateSetFaceShading(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_FACE_SHADING_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('smoothShading' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.smoothShading`,
        commandIndex,
        'smoothShading',
        'missing smoothShading',
      ),
    )
  } else if (typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue(
        'invalid-smooth-shading',
        `${path}.smoothShading`,
        commandIndex,
        'smoothShading',
        'expected a boolean smoothShading value',
      ),
    )
  }

  if ('faceIds' in command) {
    const value = command.faceIds
    if (!Array.isArray(value)) {
      issues.push(
        issue(
          'invalid-face-ids',
          `${path}.faceIds`,
          commandIndex,
          'faceIds',
          'expected an array of stored face id strings',
        ),
      )
    } else if (value.length === 0) {
      issues.push(
        issue(
          'invalid-face-ids',
          `${path}.faceIds`,
          commandIndex,
          'faceIds',
          'expected a nonempty faceIds list, or omit faceIds for every face on the part',
        ),
      )
    } else {
      const seen = new Set<string>()
      value.forEach((faceId, faceIndex) => {
        validateReferenceId(
          faceId,
          `${path}.faceIds[${faceIndex}]`,
          commandIndex,
          'faceIds',
          issues,
        )
        if (typeof faceId === 'string') {
          if (seen.has(faceId)) {
            issues.push(
              issue(
                'invalid-face-ids',
                `${path}.faceIds[${faceIndex}]`,
                commandIndex,
                'faceIds',
                `duplicate face id "${faceId}"`,
              ),
            )
          }
          seen.add(faceId)
        }
      })
    }
  }
}

function validateCutFace(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CUT_FACE_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'faceId', issues)

  if (!('direction' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.direction`,
        commandIndex,
        'direction',
        'missing direction',
      ),
    )
  } else if (command.direction !== 0 && command.direction !== 1) {
    issues.push(
      issue(
        'invalid-cut-direction',
        `${path}.direction`,
        commandIndex,
        'direction',
        'expected direction 0 or 1',
      ),
    )
  }

  if (!('fraction' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.fraction`,
        commandIndex,
        'fraction',
        'missing fraction',
      ),
    )
  } else if (
    !isFiniteNumber(command.fraction) ||
    command.fraction < CUT_FACE_MIN_FRACTION ||
    command.fraction > CUT_FACE_MAX_FRACTION
  ) {
    issues.push(
      issue(
        'invalid-cut-fraction',
        `${path}.fraction`,
        commandIndex,
        'fraction',
        `expected fraction to be a finite number in the inclusive ${CUT_FACE_MIN_FRACTION}-${CUT_FACE_MAX_FRACTION} range`,
      ),
    )
  }
}

function validateBevelEdge(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, BEVEL_EDGE_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateVertexPair(command, path, commandIndex, issues)
  validatePositiveNumberField(command, path, commandIndex, 'width', 'invalid-bevel-width', issues)

  if (!('segments' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.segments`,
        commandIndex,
        'segments',
        'missing segments',
      ),
    )
  } else if (
    typeof command.segments !== 'number' ||
    !(BEVEL_EDGE_SEGMENT_VALUES as readonly number[]).includes(command.segments)
  ) {
    issues.push(
      issue(
        'invalid-segments',
        `${path}.segments`,
        commandIndex,
        'segments',
        `expected segments to be one of ${BEVEL_EDGE_SEGMENT_VALUES.join(', ')}`,
      ),
    )
  }
}

/** A unique stored part-id list with at least two members (`partIds`). */
function validatePartIdList(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!('partIds' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.partIds`,
        commandIndex,
        'partIds',
        'missing partIds',
      ),
    )
    return
  }

  const value = command.partIds
  if (!Array.isArray(value)) {
    issues.push(
      issue(
        'invalid-part-ids',
        `${path}.partIds`,
        commandIndex,
        'partIds',
        'expected an array of stored part id strings',
      ),
    )
    return
  }

  if (value.length < 2) {
    issues.push(
      issue(
        'invalid-part-ids',
        `${path}.partIds`,
        commandIndex,
        'partIds',
        'expected at least two part ids',
      ),
    )
  }

  const seen = new Set<string>()
  value.forEach((partId, partIndex) => {
    validateReferenceId(
      partId,
      `${path}.partIds[${partIndex}]`,
      commandIndex,
      'partIds',
      issues,
    )
    if (typeof partId === 'string') {
      if (seen.has(partId)) {
        issues.push(
          issue(
            'invalid-part-ids',
            `${path}.partIds[${partIndex}]`,
            commandIndex,
            'partIds',
            `duplicate part id "${partId}"`,
          ),
        )
      }
      seen.add(partId)
    }
  })
}

function validateTransformParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, TRANSFORM_PARTS_FIELDS, path, commandIndex, issues)
  validatePartIdList(command, path, commandIndex, issues)

  let hasDeltaField = false
  if ('translation' in command) {
    hasDeltaField = true
    validateStrictVec3(
      command.translation,
      `${path}.translation`,
      commandIndex,
      'translation',
      issues,
    )
  }
  if ('rotation' in command) {
    hasDeltaField = true
    validateStrictQuaternion(
      command.rotation,
      `${path}.rotation`,
      commandIndex,
      'rotation',
      issues,
    )
  }
  if ('scale' in command) {
    hasDeltaField = true
    validateStrictPositiveScale(
      command.scale,
      `${path}.scale`,
      commandIndex,
      issues,
    )
  }

  if (!hasDeltaField) {
    issues.push(
      issue(
        'invalid-transform',
        path,
        commandIndex,
        'transform',
        'expected at least one of translation, rotation or scale',
      ),
    )
  }
}

function validateGroupParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, GROUP_PARTS_FIELDS, path, commandIndex, issues)
  validatePartIdList(command, path, commandIndex, issues)

  if (!('groupId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.groupId`,
        commandIndex,
        'groupId',
        'missing groupId',
      ),
    )
  } else {
    validateStableId(
      command.groupId,
      `${path}.groupId`,
      commandIndex,
      'groupId',
      issues,
    )
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
}

function validateWeldParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, WELD_PARTS_FIELDS, path, commandIndex, issues)
  validatePartIdList(command, path, commandIndex, issues)

  if (!('destinationId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.destinationId`,
        commandIndex,
        'destinationId',
        'missing destinationId',
      ),
    )
  } else {
    validateReferenceId(
      command.destinationId,
      `${path}.destinationId`,
      commandIndex,
      'destinationId',
      issues,
    )
  }
}

function validateLinearArray(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, LINEAR_ARRAY_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('offset' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.offset`,
        commandIndex,
        'offset',
        'missing offset',
      ),
    )
  } else {
    validateStrictVec3(
      command.offset,
      `${path}.offset`,
      commandIndex,
      'offset',
      issues,
    )
  }

  let validCount: number | null = null
  if (!('count' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.count`,
        commandIndex,
        'count',
        'missing count',
      ),
    )
  } else if (
    typeof command.count !== 'number' ||
    !Number.isSafeInteger(command.count) ||
    command.count < MIN_EXPANSION_STEPS ||
    command.count > MAX_EXPANSION_STEPS_PER_COMMAND
  ) {
    issues.push(
      issue(
        'invalid-count',
        `${path}.count`,
        commandIndex,
        'count',
        `expected a safe integer count in the ${MIN_EXPANSION_STEPS}-${MAX_EXPANSION_STEPS_PER_COMMAND} range`,
      ),
    )
  } else {
    validCount = command.count
  }

  if (!('idPrefix' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.idPrefix`,
        commandIndex,
        'idPrefix',
        'missing idPrefix',
      ),
    )
  } else {
    validateStableId(
      command.idPrefix,
      `${path}.idPrefix`,
      commandIndex,
      'idPrefix',
      issues,
    )
  }

  let includeSource: boolean | null = null
  if ('includeSource' in command) {
    if (typeof command.includeSource !== 'boolean') {
      issues.push(
        issue(
          'invalid-source-inclusion',
          `${path}.includeSource`,
          commandIndex,
          'includeSource',
          'expected a boolean includeSource',
        ),
      )
    } else {
      includeSource = command.includeSource
    }
  }

  // Generated ids are `${idPrefix}-${step}` capped at the stable-id length.
  // The default (and an explicit true) starts copies at step 1, so the
  // largest generated step is count-1; false reaches step count. Count 1
  // with the source included generates no ids and needs no headroom.
  const prefix = command.idPrefix
  if (
    validCount !== null &&
    typeof prefix === 'string' &&
    prefix.length <= MAX_STABLE_ID_LENGTH &&
    (!('includeSource' in command) || typeof command.includeSource === 'boolean')
  ) {
    const maxStep = includeSource === false ? validCount : validCount - 1
    if (
      maxStep >= 1 &&
      prefix.length + 1 + String(maxStep).length > MAX_STABLE_ID_LENGTH
    ) {
      issues.push(
        issue(
          'invalid-id',
          `${path}.idPrefix`,
          commandIndex,
          'idPrefix',
          `generated ids such as "${prefix}-${maxStep}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
  }
}

function validateRadialArray(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, RADIAL_ARRAY_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }

  if (!('pivot' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.pivot`,
        commandIndex,
        'pivot',
        'missing pivot',
      ),
    )
  } else {
    validateStrictVec3(
      command.pivot,
      `${path}.pivot`,
      commandIndex,
      'pivot',
      issues,
    )
  }

  if (!('sweepDegrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.sweepDegrees`,
        commandIndex,
        'sweepDegrees',
        'missing sweepDegrees',
      ),
    )
  } else if (
    !isFiniteNumber(command.sweepDegrees) ||
    Math.abs(command.sweepDegrees) > MAX_RADIAL_SWEEP_DEGREES
  ) {
    issues.push(
      issue(
        'invalid-sweep',
        `${path}.sweepDegrees`,
        commandIndex,
        'sweepDegrees',
        `expected a finite sweepDegrees in the -${MAX_RADIAL_SWEEP_DEGREES}-${MAX_RADIAL_SWEEP_DEGREES} range`,
      ),
    )
  }

  let validCount: number | null = null
  if (!('count' in command)) {
    issues.push(
      issue('missing-field', `${path}.count`, commandIndex, 'count', 'missing count'),
    )
  } else if (
    typeof command.count !== 'number' ||
    !Number.isSafeInteger(command.count) ||
    command.count < MIN_EXPANSION_STEPS ||
    command.count > MAX_EXPANSION_STEPS_PER_COMMAND
  ) {
    issues.push(
      issue(
        'invalid-count',
        `${path}.count`,
        commandIndex,
        'count',
        `expected a safe integer count in the ${MIN_EXPANSION_STEPS}-${MAX_EXPANSION_STEPS_PER_COMMAND} range`,
      ),
    )
  } else {
    validCount = command.count
  }

  if (!('idPrefix' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.idPrefix`,
        commandIndex,
        'idPrefix',
        'missing idPrefix',
      ),
    )
  } else {
    validateStableId(
      command.idPrefix,
      `${path}.idPrefix`,
      commandIndex,
      'idPrefix',
      issues,
    )
  }

  if (
    'phaseDegrees' in command &&
    !isFiniteNumber(command.phaseDegrees)
  ) {
    issues.push(
      issue(
        'invalid-phase',
        `${path}.phaseDegrees`,
        commandIndex,
        'phaseDegrees',
        'expected a finite phaseDegrees',
      ),
    )
  }

  if (
    'alignRotation' in command &&
    typeof command.alignRotation !== 'boolean'
  ) {
    issues.push(
      issue(
        'invalid-rotation-alignment',
        `${path}.alignRotation`,
        commandIndex,
        'alignRotation',
        'expected a boolean alignRotation',
      ),
    )
  }

  let includeSource: boolean | null = null
  if ('includeSource' in command) {
    if (typeof command.includeSource !== 'boolean') {
      issues.push(
        issue(
          'invalid-source-inclusion',
          `${path}.includeSource`,
          commandIndex,
          'includeSource',
          'expected a boolean includeSource',
        ),
      )
    } else {
      includeSource = command.includeSource
    }
  }

  // Generated ids are `${idPrefix}-${step}` capped at the stable-id length,
  // exactly as for linear-array.
  const prefix = command.idPrefix
  if (
    validCount !== null &&
    typeof prefix === 'string' &&
    prefix.length <= MAX_STABLE_ID_LENGTH &&
    (!('includeSource' in command) || typeof command.includeSource === 'boolean')
  ) {
    const maxStep = includeSource === false ? validCount : validCount - 1
    if (
      maxStep >= 1 &&
      prefix.length + 1 + String(maxStep).length > MAX_STABLE_ID_LENGTH
    ) {
      issues.push(
        issue(
          'invalid-id',
          `${path}.idPrefix`,
          commandIndex,
          'idPrefix',
          `generated ids such as "${prefix}-${maxStep}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
  }
}

function validateRadialGroupArray(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, RADIAL_GROUP_ARRAY_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'groupId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }

  if (!('pivot' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.pivot`,
        commandIndex,
        'pivot',
        'missing pivot',
      ),
    )
  } else {
    validateStrictVec3(
      command.pivot,
      `${path}.pivot`,
      commandIndex,
      'pivot',
      issues,
    )
  }

  if (!('sweepDegrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.sweepDegrees`,
        commandIndex,
        'sweepDegrees',
        'missing sweepDegrees',
      ),
    )
  } else if (
    !isFiniteNumber(command.sweepDegrees) ||
    Math.abs(command.sweepDegrees) > MAX_RADIAL_SWEEP_DEGREES
  ) {
    issues.push(
      issue(
        'invalid-sweep',
        `${path}.sweepDegrees`,
        commandIndex,
        'sweepDegrees',
        `expected a finite sweepDegrees in the -${MAX_RADIAL_SWEEP_DEGREES}-${MAX_RADIAL_SWEEP_DEGREES} range`,
      ),
    )
  }

  let validCount: number | null = null
  if (!('count' in command)) {
    issues.push(
      issue('missing-field', `${path}.count`, commandIndex, 'count', 'missing count'),
    )
  } else if (
    typeof command.count !== 'number' ||
    !Number.isSafeInteger(command.count) ||
    command.count < MIN_EXPANSION_STEPS ||
    command.count > MAX_EXPANSION_STEPS_PER_COMMAND
  ) {
    issues.push(
      issue(
        'invalid-count',
        `${path}.count`,
        commandIndex,
        'count',
        `expected a safe integer count in the ${MIN_EXPANSION_STEPS}-${MAX_EXPANSION_STEPS_PER_COMMAND} range`,
      ),
    )
  } else {
    validCount = command.count
  }

  if (!('idPrefix' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.idPrefix`,
        commandIndex,
        'idPrefix',
        'missing idPrefix',
      ),
    )
  } else {
    validateStableId(
      command.idPrefix,
      `${path}.idPrefix`,
      commandIndex,
      'idPrefix',
      issues,
    )
  }

  if (
    'phaseDegrees' in command &&
    !isFiniteNumber(command.phaseDegrees)
  ) {
    issues.push(
      issue(
        'invalid-phase',
        `${path}.phaseDegrees`,
        commandIndex,
        'phaseDegrees',
        'expected a finite phaseDegrees',
      ),
    )
  }

  if (
    'alignRotation' in command &&
    typeof command.alignRotation !== 'boolean'
  ) {
    issues.push(
      issue(
        'invalid-rotation-alignment',
        `${path}.alignRotation`,
        commandIndex,
        'alignRotation',
        'expected a boolean alignRotation',
      ),
    )
  }

  if ('linked' in command && typeof command.linked !== 'boolean') {
    issues.push(
      issue(
        'invalid-link-mode',
        `${path}.linked`,
        commandIndex,
        'linked',
        'expected a boolean linked flag',
      ),
    )
  }

  let includeSource: boolean | null = null
  if ('includeSource' in command) {
    if (typeof command.includeSource !== 'boolean') {
      issues.push(
        issue(
          'invalid-source-inclusion',
          `${path}.includeSource`,
          commandIndex,
          'includeSource',
          'expected a boolean includeSource',
        ),
      )
    } else {
      includeSource = command.includeSource
    }
  }

  // Copy-root ids are `${idPrefix}-${step}`, capped at the stable-id length.
  // Descendant ids add `-${sourceId}` and are length-checked at planning time
  // against the working document.
  const prefix = command.idPrefix
  if (
    validCount !== null &&
    typeof prefix === 'string' &&
    prefix.length <= MAX_STABLE_ID_LENGTH &&
    (!('includeSource' in command) || typeof command.includeSource === 'boolean')
  ) {
    const maxStep = includeSource === false ? validCount : validCount - 1
    if (
      maxStep >= 1 &&
      prefix.length + 1 + String(maxStep).length > MAX_STABLE_ID_LENGTH
    ) {
      issues.push(
        issue(
          'invalid-id',
          `${path}.idPrefix`,
          commandIndex,
          'idPrefix',
          `generated ids such as "${prefix}-${maxStep}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
  }

  // VUB.5 recipe/spoke fields.
  const spokeFields = [
    'spokePartId',
    'spokeAxis',
    'spokeRingOffset',
    'spokeHubInset',
    'spokeRingInset',
  ] as const
  const hasSpokeField = spokeFields.some((field) => field in command)
  if ('recipe' in command && typeof command.recipe !== 'boolean') {
    issues.push(
      issue(
        'invalid-recipe',
        `${path}.recipe`,
        commandIndex,
        'recipe',
        'expected a boolean recipe flag',
      ),
    )
  }
  const recipes = command.recipe === true
  if (!recipes && (hasSpokeField || (('recipe' in command) && command.recipe !== false))) {
    issues.push(
      issue(
        'invalid-recipe',
        `${path}.recipe`,
        commandIndex,
        'recipe',
        'spoke fields require recipe: true',
      ),
    )
  }
  if (recipes) {
    if (!('spokePartId' in command)) {
      // A recipe without spokes is valid; only validate provided fields.
      if ('spokeAxis' in command) {
        issues.push(
          issue(
            'missing-field',
            `${path}.spokePartId`,
            commandIndex,
            'spokePartId',
            'spoke fields require spokePartId',
          ),
        )
      }
    } else {
      validateReferenceId(
        command.spokePartId,
        `${path}.spokePartId`,
        commandIndex,
        'spokePartId',
        issues,
      )
    }
    if (
      'spokeAxis' in command &&
      (typeof command.spokeAxis !== 'string' ||
        !EDIT_AXES.includes(command.spokeAxis as EditAxis))
    ) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.spokeAxis`,
          commandIndex,
          'spokeAxis',
          'expected one of "x", "y", "z"',
        ),
      )
    }
    if ('spokeRingOffset' in command) {
      validateStrictVec3(
        command.spokeRingOffset,
        `${path}.spokeRingOffset`,
        commandIndex,
        'spokeRingOffset',
        issues,
      )
    }
    for (const field of ['spokeHubInset', 'spokeRingInset'] as const) {
      if (
        field in command &&
        (!isFiniteNumber(command[field]) || (command[field] as number) < 0)
      ) {
        issues.push(
          issue(
            'invalid-recipe',
            `${path}.${field}`,
            commandIndex,
            field,
            `expected ${field} to be a finite number >= 0`,
          ),
        )
      }
    }
  }
}

function validateMirrorGroup(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, MIRROR_GROUP_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'groupId', issues)

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }

  if (!('idPrefix' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.idPrefix`,
        commandIndex,
        'idPrefix',
        'missing idPrefix',
      ),
    )
  } else {
    validateStableId(
      command.idPrefix,
      `${path}.idPrefix`,
      commandIndex,
      'idPrefix',
      issues,
    )
  }

  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  // Generated ids are `${idPrefix}-${sourceId}`: their length depends on the
  // source subtree ids, so the stable-id length check happens at planning
  // time against the working document (invalid-id on idPrefix).
}

function validateSetInstanceMaterialOverride(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_INSTANCE_MATERIAL_OVERRIDE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'copyRootId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'sourceMaterialId', issues)
  if (!('replacementMaterialId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.replacementMaterialId`,
        commandIndex,
        'replacementMaterialId',
        'missing replacementMaterialId',
      ),
    )
  } else if (command.replacementMaterialId !== null) {
    validateReferenceId(
      command.replacementMaterialId,
      `${path}.replacementMaterialId`,
      commandIndex,
      'replacementMaterialId',
      issues,
    )
  }
}

function validateRefreshInstances(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, REFRESH_INSTANCES_FIELDS, path, commandIndex, issues)
  if ('copyRootId' in command) {
    validateReferenceId(command.copyRootId, `${path}.copyRootId`, commandIndex, 'copyRootId', issues)
  }
}

/**
 * Validate a bounded list of stored copy face ids: distinct, 1..64 entries.
 * Runtime resolves each against the selected link; the schema bounds only
 * enforce shape here.
 */
function validateCopyFaceIdList(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_DISTRIBUTE_FACES) {
    issues.push(
      issue(
        'invalid-count',
        path,
        commandIndex,
        field,
        `expected between 1 and ${MAX_DISTRIBUTE_FACES} face ids`,
      ),
    )
    return
  }
  const seen = new Set<string>()
  value.forEach((faceId, faceIndex) => {
    validateReferenceId(faceId, `${path}[${faceIndex}]`, commandIndex, field, issues)
    if (typeof faceId === 'string') {
      if (seen.has(faceId)) {
        issues.push(
          issue(
            'duplicate-id',
            `${path}[${faceIndex}]`,
            commandIndex,
            field,
            `duplicate face id "${faceId}"`,
          ),
        )
      }
      seen.add(faceId)
    }
  })
}

function validateSetInstancePaintOverride(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_INSTANCE_PAINT_OVERRIDE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'copyRootId', issues)
  if (!('faceIds' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.faceIds`,
        commandIndex,
        'faceIds',
        'missing faceIds',
      ),
    )
  } else {
    validateCopyFaceIdList(command.faceIds, `${path}.faceIds`, commandIndex, 'faceIds', issues)
  }
}

function validateClearInstancePaintOverride(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CLEAR_INSTANCE_PAINT_OVERRIDE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'copyRootId', issues)
  if ('faceIds' in command) {
    validateCopyFaceIdList(command.faceIds, `${path}.faceIds`, commandIndex, 'faceIds', issues)
  }
}

function validateMakeUnique(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, MAKE_UNIQUE_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'copyRootId', issues)
}

function validateInstanceGroup(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, INSTANCE_GROUP_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'groupId', issues)

  if ('linked' in command && typeof command.linked !== 'boolean') {
    issues.push(
      issue(
        'invalid-link-mode',
        `${path}.linked`,
        commandIndex,
        'linked',
        'expected a boolean linked flag',
      ),
    )
  }

  if (!('placements' in command)) {
    issues.push(
      issue('missing-field', `${path}.placements`, commandIndex, 'placements', 'missing placements'),
    )
    return
  }
  const placements = command.placements
  if (!Array.isArray(placements) || placements.length < 1 || placements.length > MAX_INSTANCE_PLACEMENTS) {
    issues.push(
      issue(
        'invalid-count',
        `${path}.placements`,
        commandIndex,
        'placements',
        `expected between 1 and ${MAX_INSTANCE_PLACEMENTS} placements`,
      ),
    )
    return
  }

  const seenIds = new Set<string>()
  placements.forEach((placement, placementIndex) => {
    const entryPath = `${path}.placements[${placementIndex}]`
    if (!isRecord(placement)) {
      issues.push(
        issue(
          'invalid-count',
          entryPath,
          commandIndex,
          'placements',
          'expected a placement object with id and position',
        ),
      )
      return
    }
    validateKnownFields(placement, INSTANCE_PLACEMENT_FIELDS, entryPath, commandIndex, issues)

    if (!('id' in placement)) {
      issues.push(
        issue('missing-field', `${entryPath}.id`, commandIndex, 'id', 'missing id'),
      )
    } else {
      validateStableId(placement.id, `${entryPath}.id`, commandIndex, 'id', issues)
      if (typeof placement.id === 'string') {
        if (seenIds.has(placement.id)) {
          issues.push(
            issue(
              'duplicate-id',
              `${entryPath}.id`,
              commandIndex,
              'id',
              `duplicate placement id "${placement.id}"`,
            ),
          )
        }
        seenIds.add(placement.id)
      }
    }

    if (!('position' in placement)) {
      issues.push(
        issue('missing-field', `${entryPath}.position`, commandIndex, 'position', 'missing position'),
      )
    } else {
      validateStrictVec3(placement.position, `${entryPath}.position`, commandIndex, 'position', issues)
    }

    if ('rotation' in placement) {
      validateStrictQuaternion(
        placement.rotation,
        `${entryPath}.rotation`,
        commandIndex,
        'rotation',
        issues,
      )
    }
    if ('scale' in placement) {
      validateScale(placement.scale, `${entryPath}.scale`, commandIndex, issues)
    }
    if ('name' in placement) {
      validateName(placement.name, `${entryPath}.name`, commandIndex, issues)
    }
    if ('materialOverrides' in placement) {
      const overrides = placement.materialOverrides
      if (
        !isRecord(overrides) ||
        Object.values(overrides).some(
          (target) => typeof target !== 'string' || target.trim().length === 0,
        ) ||
        Object.keys(overrides).some((key) => key.trim().length === 0)
      ) {
        issues.push(
          issue(
            'invalid-material-appearance',
            `${entryPath}.materialOverrides`,
            commandIndex,
            'materialOverrides',
            'expected a record of source material id to replacement material id strings',
          ),
        )
      }
    }
  })
}

function validateDuplicateGroup(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DUPLICATE_GROUP_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'groupId', issues)

  if (!('idPrefix' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.idPrefix`,
        commandIndex,
        'idPrefix',
        'missing idPrefix',
      ),
    )
  } else {
    validateStableId(
      command.idPrefix,
      `${path}.idPrefix`,
      commandIndex,
      'idPrefix',
      issues,
    )
  }

  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if ('offset' in command) {
    validateStrictVec3(
      command.offset,
      `${path}.offset`,
      commandIndex,
      'offset',
      issues,
    )
  }

  // Generated ids are `${idPrefix}-${sourceId}`: their length depends on the
  // source subtree ids, so the stable-id length check happens at planning
  // time against the working document (invalid-id on idPrefix).
}

/**
 * Strict parent-local {min, max} box for `scatter-parts`: exact members,
 * finite vec3 ends, and min <= max on every axis (equal ends are legal).
 * Every structural problem is `invalid-bounds` on the box field.
 */
function validateScatterVec3Box(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-bounds',
        path,
        commandIndex,
        field,
        `expected a { min, max } ${field} object`,
      ),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['min', 'max'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          field,
          `unknown field "${key}"`,
        ),
      )
    }
  }

  const ends: Partial<Record<'min' | 'max', Record<string, unknown>>> = {}
  for (const end of ['min', 'max'] as const) {
    if (!(end in value)) {
      issues.push(
        issue(
          'invalid-bounds',
          `${path}.${end}`,
          commandIndex,
          field,
          `missing ${field}.${end}`,
        ),
      )
      continue
    }
    const endValue = value[end]
    if (!isRecord(endValue)) {
      issues.push(
        issue(
          'invalid-bounds',
          `${path}.${end}`,
          commandIndex,
          field,
          `expected ${field}.${end} to be a { x, y, z } object`,
        ),
      )
      continue
    }
    ends[end] = endValue
    for (const key of Object.keys(endValue)) {
      if (!['x', 'y', 'z'].includes(key)) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.${end}.${key}`,
            commandIndex,
            field,
            `unknown field "${key}"`,
          ),
        )
      }
    }
    for (const axis of ['x', 'y', 'z'] as const) {
      if (!isFiniteNumber(endValue[axis])) {
        issues.push(
          issue(
            'invalid-bounds',
            `${path}.${end}.${axis}`,
            commandIndex,
            field,
            `expected ${field}.${end}.${axis} to be a finite number`,
          ),
        )
      }
    }
  }

  const min = ends.min
  const max = ends.max
  if (
    min !== undefined &&
    max !== undefined &&
    (['x', 'y', 'z'] as const).every((axis) => isFiniteNumber(min[axis]) && isFiniteNumber(max[axis]))
  ) {
    for (const axis of ['x', 'y', 'z'] as const) {
      if ((min[axis] as number) > (max[axis] as number)) {
        issues.push(
          issue(
            'invalid-bounds',
            path,
            commandIndex,
            field,
            `expected ${field}.min.${axis} to be at most ${field}.max.${axis}`,
          ),
        )
        break
      }
    }
  }
}

/**
 * Strict {min, max} numeric range for `scatter-parts`: exact members,
 * finite ends, min <= max, plus the field-specific bound from `check`
 * (rotation window / positive scale floor), reported as `code`.
 */
function validateScatterScalarRange(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  code: EditDslIssueCode,
  check: (min: number, max: number) => string | null,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(code, path, commandIndex, field, `expected a { min, max } ${field} object`),
    )
    return
  }

  for (const key of Object.keys(value)) {
    if (!['min', 'max'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          field,
          `unknown field "${key}"`,
        ),
      )
    }
  }

  let min: number | null = null
  let max: number | null = null
  for (const end of ['min', 'max'] as const) {
    if (!isFiniteNumber(value[end])) {
      issues.push(
        issue(
          code,
          `${path}.${end}`,
          commandIndex,
          field,
          `expected ${field}.${end} to be a finite number`,
        ),
      )
    } else if (end === 'min') {
      min = value[end]
    } else {
      max = value[end]
    }
  }

  if (min !== null && max !== null) {
    if (min > max) {
      issues.push(
        issue(
          code,
          path,
          commandIndex,
          field,
          `expected ${field}.min to be at most ${field}.max`,
        ),
      )
      return
    }
    const problem = check(min, max)
    if (problem !== null) {
      issues.push(issue(code, path, commandIndex, field, problem))
    }
  }
}

function validateScatterParts(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SCATTER_PARTS_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('idPrefix' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.idPrefix`,
        commandIndex,
        'idPrefix',
        'missing idPrefix',
      ),
    )
  } else {
    validateStableId(
      command.idPrefix,
      `${path}.idPrefix`,
      commandIndex,
      'idPrefix',
      issues,
    )
  }

  if (!('seed' in command)) {
    issues.push(
      issue('missing-field', `${path}.seed`, commandIndex, 'seed', 'missing seed'),
    )
  } else if (
    typeof command.seed !== 'number' ||
    !Number.isSafeInteger(command.seed) ||
    command.seed < 0 ||
    command.seed > MAX_SCATTER_SEED
  ) {
    issues.push(
      issue(
        'invalid-seed',
        `${path}.seed`,
        commandIndex,
        'seed',
        `expected a safe integer seed in the 0-${MAX_SCATTER_SEED} range`,
      ),
    )
  }

  if (!('bounds' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.bounds`,
        commandIndex,
        'bounds',
        'missing bounds',
      ),
    )
  } else {
    validateScatterVec3Box(
      command.bounds,
      `${path}.bounds`,
      commandIndex,
      'bounds',
      issues,
    )
  }

  let validCount: number | null = null
  if (!('count' in command)) {
    issues.push(
      issue('missing-field', `${path}.count`, commandIndex, 'count', 'missing count'),
    )
  } else if (
    typeof command.count !== 'number' ||
    !Number.isSafeInteger(command.count) ||
    command.count < MIN_EXPANSION_STEPS ||
    command.count > MAX_EXPANSION_STEPS_PER_COMMAND
  ) {
    issues.push(
      issue(
        'invalid-count',
        `${path}.count`,
        commandIndex,
        'count',
        `expected a safe integer count in the ${MIN_EXPANSION_STEPS}-${MAX_EXPANSION_STEPS_PER_COMMAND} range`,
      ),
    )
  } else {
    validCount = command.count
  }

  if ('rotationDegrees' in command) {
    validateScatterScalarRange(
      command.rotationDegrees,
      `${path}.rotationDegrees`,
      commandIndex,
      'rotationDegrees',
      'invalid-rotation-range',
      (min, max) =>
        min < -MAX_SCATTER_ROTATION_DEGREES || max > MAX_SCATTER_ROTATION_DEGREES
          ? `expected rotationDegrees within the -${MAX_SCATTER_ROTATION_DEGREES}-${MAX_SCATTER_ROTATION_DEGREES} range`
          : null,
      issues,
    )
  }

  if ('scaleRange' in command) {
    validateScatterScalarRange(
      command.scaleRange,
      `${path}.scaleRange`,
      commandIndex,
      'scaleRange',
      'invalid-scale-range',
      (min) => (min <= 0 ? 'expected scaleRange.min to be greater than 0' : null),
      issues,
    )
  }

  if ('exclusions' in command) {
    if (!Array.isArray(command.exclusions)) {
      issues.push(
        issue(
          'invalid-bounds',
          `${path}.exclusions`,
          commandIndex,
          'exclusions',
          'expected exclusions to be an array of { min, max } boxes',
        ),
      )
    } else {
      if (command.exclusions.length > MAX_SCATTER_EXCLUSIONS_PER_COMMAND) {
        issues.push(
          issue(
            'invalid-bounds',
            `${path}.exclusions`,
            commandIndex,
            'exclusions',
            `expected at most ${MAX_SCATTER_EXCLUSIONS_PER_COMMAND} exclusions, received ${command.exclusions.length}`,
          ),
        )
      }
      command.exclusions.forEach((exclusion, exclusionIndex) => {
        validateScatterVec3Box(
          exclusion,
          `${path}.exclusions[${exclusionIndex}]`,
          commandIndex,
          'exclusions',
          issues,
        )
      })
    }
  }

  // Generated ids are `${idPrefix}-${step}` for steps 1..count (copies-only),
  // exactly as for the arrays without a source step.
  const prefix = command.idPrefix
  if (
    validCount !== null &&
    typeof prefix === 'string' &&
    prefix.length <= MAX_STABLE_ID_LENGTH
  ) {
    if (prefix.length + 1 + String(validCount).length > MAX_STABLE_ID_LENGTH) {
      issues.push(
        issue(
          'invalid-id',
          `${path}.idPrefix`,
          commandIndex,
          'idPrefix',
          `generated ids such as "${prefix}-${validCount}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
  }
}

/**
 * Optional caller-supplied partId (D01) for the six mesh/profile creation
 * commands: same stable-id grammar as add-part when present.
 */
function validateOptionalCreationPartId(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if ('partId' in command) {
    validateStableId(
      command.partId,
      `${path}.partId`,
      commandIndex,
      'partId',
      issues,
    )
  }
}

function validateCreateArc(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_ARC_FIELDS, path, commandIndex, issues)

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  let radius: number | null = null
  if (!('radius' in command)) {
    issues.push(issue('missing-field', `${path}.radius`, commandIndex, 'radius', 'missing radius'))
  } else if (!isFiniteNumber(command.radius) || command.radius <= 0) {
    issues.push(
      issue(
        'invalid-arc-radius',
        `${path}.radius`,
        commandIndex,
        'radius',
        'expected radius to be a finite number greater than 0',
      ),
    )
  } else {
    radius = command.radius
  }

  let tubeRadius: number | null = null
  if (!('tubeRadius' in command)) {
    issues.push(
      issue('missing-field', `${path}.tubeRadius`, commandIndex, 'tubeRadius', 'missing tubeRadius'),
    )
  } else if (!isFiniteNumber(command.tubeRadius) || command.tubeRadius <= 0) {
    issues.push(
      issue(
        'invalid-arc-tube-radius',
        `${path}.tubeRadius`,
        commandIndex,
        'tubeRadius',
        'expected tubeRadius to be a finite number greater than 0',
      ),
    )
  } else {
    tubeRadius = command.tubeRadius
  }
  if (radius !== null && tubeRadius !== null && tubeRadius >= radius) {
    issues.push(
      issue(
        'invalid-arc-tube-radius',
        `${path}.tubeRadius`,
        commandIndex,
        'tubeRadius',
        `expected tubeRadius (${tubeRadius}) to be less than radius (${radius}); at or past the radius the tube hole closes and the swept ring self-intersects`,
      ),
    )
  }

  if (!('spanDegrees' in command)) {
    issues.push(
      issue('missing-field', `${path}.spanDegrees`, commandIndex, 'spanDegrees', 'missing spanDegrees'),
    )
  } else if (
    !isFiniteNumber(command.spanDegrees) ||
    command.spanDegrees === 0 ||
    Math.abs(command.spanDegrees) > MAX_ARC_SPAN_DEGREES
  ) {
    issues.push(
      issue(
        'invalid-arc-span',
        `${path}.spanDegrees`,
        commandIndex,
        'spanDegrees',
        `expected spanDegrees to be finite, non-zero and within ±${MAX_ARC_SPAN_DEGREES}`,
      ),
    )
  }

  const segmentFields: ReadonlyArray<readonly [string, number, number]> = [
    ['arcSegments', MIN_ARC_SEGMENTS, MAX_ARC_SEGMENTS],
    ['tubeSegments', MIN_ARC_TUBE_SEGMENTS, MAX_ARC_TUBE_SEGMENTS],
  ]
  for (const [field, minimum, maximum] of segmentFields) {
    if (!(field in command)) {
      issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
    } else if (
      typeof command[field] !== 'number' ||
      !Number.isSafeInteger(command[field]) ||
      (command[field] as number) < minimum ||
      (command[field] as number) > maximum
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a safe integer in the ${minimum}-${maximum} range`,
        ),
      )
    }
  }

  if ('caps' in command && typeof command.caps !== 'boolean') {
    issues.push(
      issue(
        'invalid-arc-caps',
        `${path}.caps`,
        commandIndex,
        'caps',
        'expected a boolean caps value',
      ),
    )
  }
  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue(
        'invalid-smooth-shading',
        `${path}.smoothShading`,
        commandIndex,
        'smoothShading',
        'expected a boolean smoothShading value',
      ),
    )
  }
}

function validateCreateSurface(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_SURFACE_FIELDS, path, commandIndex, issues)

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  // Rectangular control net: row/column counts first, then ragged rows,
  // then per-triple finiteness (mirrors the builder's normalize order).
  let rowCount: number | null = null
  let columnCount: number | null = null
  if (!('points' in command)) {
    issues.push(
      issue('missing-field', `${path}.points`, commandIndex, 'points', 'missing points'),
    )
  } else if (!Array.isArray(command.points)) {
    issues.push(
      issue(
        'invalid-surface-points',
        `${path}.points`,
        commandIndex,
        'points',
        `expected points to be an array of ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} rows`,
      ),
    )
  } else {
    const rows = command.points
    rowCount = rows.length
    if (rows.length < MIN_SURFACE_CONTROL_AXIS || rows.length > MAX_SURFACE_CONTROL_AXIS) {
      issues.push(
        issue(
          'invalid-surface-points',
          `${path}.points`,
          commandIndex,
          'points',
          `expected points to hold ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} rows; got ${rows.length}`,
        ),
      )
    }
    for (let u = 0; u < rows.length; u += 1) {
      const row: unknown = rows[u]
      if (
        !Array.isArray(row) ||
        row.length < MIN_SURFACE_CONTROL_AXIS ||
        row.length > MAX_SURFACE_CONTROL_AXIS
      ) {
        issues.push(
          issue(
            'invalid-surface-points',
            `${path}.points[${u}]`,
            commandIndex,
            `points[${u}]`,
            `expected points[${u}] to hold ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} columns; got ${Array.isArray(row) ? row.length : typeof row}`,
          ),
        )
        continue
      }
      if (columnCount === null) {
        columnCount = row.length
      } else if (row.length !== columnCount) {
        issues.push(
          issue(
            'invalid-surface-points',
            `${path}.points[${u}]`,
            commandIndex,
            `points[${u}]`,
            `ragged control net: expected ${columnCount} columns like the first row; got ${row.length}`,
          ),
        )
        continue
      }
      for (let v = 0; v < row.length; v += 1) {
        const point: unknown = row[v]
        if (!Array.isArray(point) || point.length !== 3) {
          issues.push(
            issue(
              'invalid-surface-points',
              `${path}.points[${u}][${v}]`,
              commandIndex,
              `points[${u}][${v}]`,
              `expected points[${u}][${v}] to be an [x, y, z] triple`,
            ),
          )
          continue
        }
        for (let k = 0; k < 3; k += 1) {
          if (!isFiniteNumber(point[k])) {
            issues.push(
              issue(
                'invalid-surface-points',
                `${path}.points[${u}][${v}][${k}]`,
                commandIndex,
                `points[${u}][${v}][${k}]`,
                `expected points[${u}][${v}][${k}] to be a finite number`,
              ),
            )
            break
          }
        }
      }
    }
    if (columnCount === null && rows.length > 0 && Array.isArray(rows[0])) {
      columnCount = (rows[0] as unknown[]).length
    }
  }

  const segmentValue = (field: 'uSegments' | 'vSegments'): number | null => {
    if (!(field in command)) {
      issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
      return null
    }
    const value = command[field]
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < MIN_SURFACE_SEGMENTS ||
      value > MAX_SURFACE_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a safe integer in the ${MIN_SURFACE_SEGMENTS}-${MAX_SURFACE_SEGMENTS} range`,
        ),
      )
      return null
    }
    return value as number
  }
  const uSegments = segmentValue('uSegments')
  const vSegments = segmentValue('vSegments')

  const wrapValue = (field: 'wrapU' | 'wrapV'): boolean => {
    if (!(field in command)) return false
    if (typeof command[field] !== 'boolean') {
      issues.push(
        issue(
          'invalid-surface-wrap',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a boolean`,
        ),
      )
      return false
    }
    return command[field] as boolean
  }
  const wrapU = wrapValue('wrapU')
  const wrapV = wrapValue('wrapV')
  if (wrapU && rowCount !== null && rowCount < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapU`,
        commandIndex,
        'wrapU',
        'a wrapped U axis needs at least 3 controls',
      ),
    )
  }
  if (wrapU && uSegments !== null && uSegments < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapU`,
        commandIndex,
        'wrapU',
        'a wrapped U axis needs at least 3 samples',
      ),
    )
  }
  if (wrapV && columnCount !== null && columnCount < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapV`,
        commandIndex,
        'wrapV',
        'a wrapped V axis needs at least 3 controls',
      ),
    )
  }
  if (wrapV && vSegments !== null && vSegments < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapV`,
        commandIndex,
        'wrapV',
        'a wrapped V axis needs at least 3 samples',
      ),
    )
  }

  if ('interpolation' in command) {
    const value = command.interpolation
    if (
      typeof value !== 'string' ||
      !(SURFACE_INTERPOLATION_VALUES as readonly string[]).includes(value)
    ) {
      issues.push(
        issue(
          'invalid-surface-interpolation',
          `${path}.interpolation`,
          commandIndex,
          'interpolation',
          `expected interpolation to be one of ${SURFACE_INTERPOLATION_VALUES.join(', ')}`,
        ),
      )
    }
  }
  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue(
        'invalid-smooth-shading',
        `${path}.smoothShading`,
        commandIndex,
        'smoothShading',
        'expected a boolean smoothShading value',
      ),
    )
  }
}

function validateCreatePairedControlSurfaces(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(
    command,
    CREATE_PAIRED_CONTROL_SURFACES_FIELDS,
    path,
    commandIndex,
    issues,
  )
  validateRequiredReferenceId(command, path, commandIndex, 'hullPartId', issues)
  if (!('station' in command)) {
    issues.push(
      issue('missing-field', `${path}.station`, commandIndex, 'station', 'missing station'),
    )
  } else if (
    !isFiniteNumber(command.station) ||
    command.station < 0 ||
    command.station > 1
  ) {
    issues.push(
      issue(
        'invalid-recipe',
        `${path}.station`,
        commandIndex,
        'station',
        'expected station to be a finite number in the inclusive 0..1 range',
      ),
    )
  }
  if (!('offset' in command)) {
    issues.push(
      issue('missing-field', `${path}.offset`, commandIndex, 'offset', 'missing offset'),
    )
  } else {
    validatePosition(command.offset, `${path}.offset`, commandIndex, issues)
  }
  if ('mirrorAxis' in command) {
    if (
      typeof command.mirrorAxis !== 'string' ||
      !(EDIT_AXIS_VALUES as readonly string[]).includes(command.mirrorAxis)
    ) {
      issues.push(
        issue(
          'invalid-axis',
          `${path}.mirrorAxis`,
          commandIndex,
          'mirrorAxis',
          `expected mirrorAxis to be one of ${EDIT_AXIS_VALUES.join(', ')}`,
        ),
      )
    }
  }
  if ('mountingBasis' in command) {
    validateRotation(
      command.mountingBasis,
      `${path}.mountingBasis`,
      commandIndex,
      issues,
    )
  }
  if (!('idPrefix' in command)) {
    issues.push(
      issue('missing-field', `${path}.idPrefix`, commandIndex, 'idPrefix', 'missing idPrefix'),
    )
  } else {
    validateStableId(
      command.idPrefix,
      `${path}.idPrefix`,
      commandIndex,
      'idPrefix',
      issues,
    )
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(
      command.baseColor,
      `${path}.baseColor`,
      commandIndex,
      issues,
      'baseColor',
    )
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }

  let rowCount: number | null = null
  let columnCount: number | null = null
  if (!('points' in command)) {
    issues.push(
      issue('missing-field', `${path}.points`, commandIndex, 'points', 'missing points'),
    )
  } else if (!Array.isArray(command.points)) {
    issues.push(
      issue(
        'invalid-surface-points',
        `${path}.points`,
        commandIndex,
        'points',
        `expected points to be an array of ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} rows`,
      ),
    )
  } else {
    const rows = command.points
    rowCount = rows.length
    if (rows.length < MIN_SURFACE_CONTROL_AXIS || rows.length > MAX_SURFACE_CONTROL_AXIS) {
      issues.push(
        issue(
          'invalid-surface-points',
          `${path}.points`,
          commandIndex,
          'points',
          `expected points to hold ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} rows; got ${rows.length}`,
        ),
      )
    }
    for (let u = 0; u < rows.length; u += 1) {
      const row: unknown = rows[u]
      if (
        !Array.isArray(row) ||
        row.length < MIN_SURFACE_CONTROL_AXIS ||
        row.length > MAX_SURFACE_CONTROL_AXIS
      ) {
        issues.push(
          issue(
            'invalid-surface-points',
            `${path}.points[${u}]`,
            commandIndex,
            `points[${u}]`,
            `expected points[${u}] to hold ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} columns; got ${Array.isArray(row) ? row.length : typeof row}`,
          ),
        )
        continue
      }
      if (columnCount === null) {
        columnCount = row.length
      } else if (row.length !== columnCount) {
        issues.push(
          issue(
            'invalid-surface-points',
            `${path}.points[${u}]`,
            commandIndex,
            `points[${u}]`,
            `ragged control net: expected ${columnCount} columns like the first row; got ${row.length}`,
          ),
        )
        continue
      }
      for (let v = 0; v < row.length; v += 1) {
        const point: unknown = row[v]
        if (!Array.isArray(point) || point.length !== 3) {
          issues.push(
            issue(
              'invalid-surface-points',
              `${path}.points[${u}][${v}]`,
              commandIndex,
              `points[${u}][${v}]`,
              `expected points[${u}][${v}] to be an [x, y, z] triple`,
            ),
          )
          continue
        }
        for (let k = 0; k < 3; k += 1) {
          if (!isFiniteNumber(point[k])) {
            issues.push(
              issue(
                'invalid-surface-points',
                `${path}.points[${u}][${v}][${k}]`,
                commandIndex,
                `points[${u}][${v}][${k}]`,
                `expected points[${u}][${v}][${k}] to be a finite number`,
              ),
            )
            break
          }
        }
      }
    }
  }
  const segmentValue = (field: 'uSegments' | 'vSegments'): number | null => {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
      return null
    }
    const value = command[field]
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < MIN_SURFACE_SEGMENTS ||
      value > MAX_SURFACE_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a safe integer in the ${MIN_SURFACE_SEGMENTS}-${MAX_SURFACE_SEGMENTS} range`,
        ),
      )
      return null
    }
    return value as number
  }
  const uSegments = segmentValue('uSegments')
  const vSegments = segmentValue('vSegments')
  const wrapValue = (field: 'wrapU' | 'wrapV'): boolean => {
    if (!(field in command)) return false
    if (typeof command[field] !== 'boolean') {
      issues.push(
        issue(
          'invalid-surface-wrap',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a boolean`,
        ),
      )
      return false
    }
    return command[field] as boolean
  }
  const wrapU = wrapValue('wrapU')
  const wrapV = wrapValue('wrapV')
  if (wrapU && rowCount !== null && rowCount < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapU`,
        commandIndex,
        'wrapU',
        'a wrapped U axis needs at least 3 controls',
      ),
    )
  }
  if (wrapU && uSegments !== null && uSegments < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapU`,
        commandIndex,
        'wrapU',
        'a wrapped U axis needs at least 3 samples',
      ),
    )
  }
  if (wrapV && columnCount !== null && columnCount < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapV`,
        commandIndex,
        'wrapV',
        'a wrapped V axis needs at least 3 controls',
      ),
    )
  }
  if (wrapV && vSegments !== null && vSegments < 3) {
    issues.push(
      issue(
        'invalid-surface-wrap',
        `${path}.wrapV`,
        commandIndex,
        'wrapV',
        'a wrapped V axis needs at least 3 samples',
      ),
    )
  }
  if ('interpolation' in command) {
    const value = command.interpolation
    if (
      typeof value !== 'string' ||
      !(SURFACE_INTERPOLATION_VALUES as readonly string[]).includes(value)
    ) {
      issues.push(
        issue(
          'invalid-surface-interpolation',
          `${path}.interpolation`,
          commandIndex,
          'interpolation',
          `expected interpolation to be one of ${SURFACE_INTERPOLATION_VALUES.join(', ')}`,
        ),
      )
    }
  }
  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue(
        'invalid-smooth-shading',
        `${path}.smoothShading`,
        commandIndex,
        'smoothShading',
        'expected a boolean smoothShading value',
      ),
    )
  }
}

function validateCreateShape(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_SHAPE_FIELDS, path, commandIndex, issues)

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  // Strict discriminator: variant fields are validated only for the
  // selected shape, so a field belonging to another variant surfaces as
  // unknown-field above and a bad discriminator rejects here.
  let shape: string | null = null
  if (!('shape' in command)) {
    issues.push(issue('missing-field', `${path}.shape`, commandIndex, 'shape', 'missing shape'))
  } else if (
    typeof command.shape !== 'string' ||
    !(CREATE_SHAPE_VALUES as readonly string[]).includes(command.shape)
  ) {
    issues.push(
      issue(
        'invalid-shape',
        `${path}.shape`,
        commandIndex,
        'shape',
        `expected shape to be one of ${CREATE_SHAPE_VALUES.join(', ')}`,
      ),
    )
  } else {
    shape = command.shape
  }

  // Cross-variant fields reject as unknown-field (the known-field union
  // above only rejects names no variant declares).
  const variantFields: Record<string, readonly string[]> = {
    superellipsoid: ['height', 'latitudeExponent', 'longitudeExponent', 'segments', 'rings'],
    'rounded-box': ['height', 'cornerRadii', 'cornerSteps'],
    'corner-wedge': ['cornerHeights'],
    capsule: ['height', 'bottomRadius', 'topRadius', 'segments', 'steps'],
    dome: ['height', 'radius', 'segments', 'steps'],
    ogive: ['height', 'radius', 'segments', 'steps'],
    frustum: ['height', 'bottomRadius', 'topRadius', 'segments'],
    airfoil: ['chord', 'thickness', 'camber', 'span', 'tipScale', 'segments'],
    helix: ['radius', 'pitch', 'turns', 'tubeRadius', 'steps', 'segments'],
    'annular-sector': ['innerRadius', 'outerRadius', 'height', 'spanDegrees', 'segments', 'contour'],
  }
  if (shape !== null) {
    for (const [otherShape, fields] of Object.entries(variantFields)) {
      if (otherShape === shape) continue
      for (const field of fields) {
        if (field in command && !variantFields[shape].includes(field)) {
          issues.push(
            issue(
              'unknown-field',
              `${path}.${field}`,
              commandIndex,
              field,
              `field ${field} does not belong to shape "${shape}"`,
            ),
          )
        }
      }
    }
  }

  const dimension = (field: 'width' | 'height' | 'depth', required: boolean): boolean => {
    if (!(field in command)) {
      if (required) {
        issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
      }
      return false
    }
    if (!isFiniteNumber(command[field]) || (command[field] as number) <= 0) {
      issues.push(
        issue(
          'invalid-dimensions',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be a finite number greater than 0`,
        ),
      )
      return false
    }
    return true
  }

  if (shape === 'superellipsoid' || shape === 'rounded-box') {
    dimension('width', true)
    dimension('height', true)
    dimension('depth', true)
  } else if (shape === 'corner-wedge') {
    dimension('width', true)
    dimension('depth', true)
  } else if (
    shape === 'capsule' ||
    shape === 'dome' ||
    shape === 'ogive' ||
    shape === 'frustum'
  ) {
    // Axial variants revolve about +Y: width/depth (shared with the other
    // variants) belong to another variant here.
    for (const field of ['width', 'depth'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.${field}`,
            commandIndex,
            field,
            `field ${field} does not belong to shape "${shape}"`,
          ),
        )
      }
    }
    dimension('height', true)
  }

  if (shape === 'superellipsoid') {
    for (const field of ['latitudeExponent', 'longitudeExponent'] as const) {
      if (field in command) {
        const value = command[field]
        if (
          !isFiniteNumber(value) ||
          (value as number) < MIN_SUPERELLIPSOID_EXPONENT ||
          (value as number) > MAX_SUPERELLIPSOID_EXPONENT
        ) {
          issues.push(
            issue(
              'invalid-exponent',
              `${path}.${field}`,
              commandIndex,
              field,
              `expected ${field} to be a finite number in the ${MIN_SUPERELLIPSOID_EXPONENT}-${MAX_SUPERELLIPSOID_EXPONENT} range`,
            ),
          )
        }
      }
    }
    const resolutionFields: ReadonlyArray<readonly [string, number, number]> = [
      ['segments', MIN_SUPERELLIPSOID_SEGMENTS, MAX_SUPERELLIPSOID_SEGMENTS],
      ['rings', MIN_SUPERELLIPSOID_RINGS, MAX_SUPERELLIPSOID_RINGS],
    ]
    for (const [field, minimum, maximum] of resolutionFields) {
      if (!(field in command)) {
        issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
      } else if (
        typeof command[field] !== 'number' ||
        !Number.isSafeInteger(command[field]) ||
        (command[field] as number) < minimum ||
        (command[field] as number) > maximum
      ) {
        issues.push(
          issue(
            'invalid-segments',
            `${path}.${field}`,
            commandIndex,
            field,
            `expected ${field} to be a safe integer in the ${minimum}-${maximum} range`,
          ),
        )
      }
    }
  }

  if (shape === 'rounded-box') {
    let radii: number[] | null = null
    if (!('cornerRadii' in command)) {
      issues.push(
        issue('missing-field', `${path}.cornerRadii`, commandIndex, 'cornerRadii', 'missing cornerRadii'),
      )
    } else if (!Array.isArray(command.cornerRadii) || command.cornerRadii.length !== CORNER_COUNT) {
      issues.push(
        issue(
          'invalid-corner-radius',
          `${path}.cornerRadii`,
          commandIndex,
          'cornerRadii',
          `expected cornerRadii to be an array of exactly ${CORNER_COUNT} finite numbers >= 0`,
        ),
      )
    } else {
      radii = command.cornerRadii as number[]
      for (let i = 0; i < CORNER_COUNT; i += 1) {
        const entry = radii[i]
        if (!isFiniteNumber(entry) || entry < 0) {
          issues.push(
            issue(
              'invalid-corner-radius',
              `${path}.cornerRadii[${i}]`,
              commandIndex,
              'cornerRadii',
              `expected cornerRadii[${i}] to be a finite number >= 0`,
            ),
          )
          radii = null
          break
        }
      }
    }
    if (!('cornerSteps' in command)) {
      issues.push(
        issue('missing-field', `${path}.cornerSteps`, commandIndex, 'cornerSteps', 'missing cornerSteps'),
      )
    } else if (
      typeof command.cornerSteps !== 'number' ||
      !Number.isSafeInteger(command.cornerSteps) ||
      (command.cornerSteps as number) < MIN_CORNER_STEPS ||
      (command.cornerSteps as number) > MAX_CORNER_STEPS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.cornerSteps`,
          commandIndex,
          'cornerSteps',
          `expected cornerSteps to be a safe integer in the ${MIN_CORNER_STEPS}-${MAX_CORNER_STEPS} range`,
        ),
      )
    }
    if (radii !== null) {
      const width = command.width as number
      const height = command.height as number
      const edges: ReadonlyArray<readonly [number, number, number, string]> = [
        [0, 1, width, 'bottom edge (width)'],
        [1, 2, height, 'right edge (height)'],
        [2, 3, width, 'top edge (width)'],
        [3, 0, height, 'left edge (height)'],
      ]
      if (isFiniteNumber(width) && width > 0 && isFiniteNumber(height) && height > 0) {
        for (const [a, b, length, edgeName] of edges) {
          if (radii[a] + radii[b] > length) {
            issues.push(
              issue(
                'invalid-corner-radius',
                `${path}.cornerRadii`,
                commandIndex,
                'cornerRadii',
                `cornerRadii ${a} and ${b} overlap on the ${edgeName}: ${radii[a]} + ${radii[b]} exceeds ${length}`,
              ),
            )
            break
          }
        }
      }
    }
  }

  if (shape === 'corner-wedge') {
    if (!('cornerHeights' in command)) {
      issues.push(
        issue('missing-field', `${path}.cornerHeights`, commandIndex, 'cornerHeights', 'missing cornerHeights'),
      )
    } else if (!Array.isArray(command.cornerHeights) || command.cornerHeights.length !== CORNER_COUNT) {
      issues.push(
        issue(
          'invalid-corner-height',
          `${path}.cornerHeights`,
          commandIndex,
          'cornerHeights',
          `expected cornerHeights to be an array of exactly ${CORNER_COUNT} finite numbers > 0`,
        ),
      )
    } else {
      const heights = command.cornerHeights as unknown[]
      for (let i = 0; i < CORNER_COUNT; i += 1) {
        const entry = heights[i]
        if (!isFiniteNumber(entry) || (entry as number) <= 0) {
          issues.push(
            issue(
              'invalid-corner-height',
              `${path}.cornerHeights[${i}]`,
              commandIndex,
              'cornerHeights',
              `expected cornerHeights[${i}] to be a finite number greater than 0`,
            ),
          )
          break
        }
      }
    }
  }

  if (
    shape === 'capsule' ||
    shape === 'dome' ||
    shape === 'ogive' ||
    shape === 'frustum'
  ) {
    const positiveDimension = (field: 'radius' | 'bottomRadius' | 'topRadius'): boolean => {
      if (!(field in command)) {
        issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
        return false
      }
      if (!isFiniteNumber(command[field]) || (command[field] as number) <= 0) {
        issues.push(
          issue(
            'invalid-dimensions',
            `${path}.${field}`,
            commandIndex,
            field,
            `expected ${field} to be a finite number greater than 0`,
          ),
        )
        return false
      }
      return true
    }
    if (shape === 'dome' || shape === 'ogive') {
      positiveDimension('radius')
    } else {
      // Capsule and frustum radii are checked independently.
      const bottomOk = positiveDimension('bottomRadius')
      const topOk = positiveDimension('topRadius')
      if (shape === 'capsule' && bottomOk && topOk) {
        const height = command.height as number
        const bottomRadius = command.bottomRadius as number
        const topRadius = command.topRadius as number
        if (isFiniteNumber(height) && height > 0 && !(height > bottomRadius + topRadius)) {
          issues.push(
            issue(
              'invalid-dimensions',
              `${path}.height`,
              commandIndex,
              'height',
              `expected height to exceed bottomRadius + topRadius (${bottomRadius} + ${topRadius} = ${bottomRadius + topRadius}); the residual capsule body must be greater than 0`,
            ),
          )
        }
      }
    }
    if (!('segments' in command)) {
      issues.push(issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'))
    } else if (
      typeof command.segments !== 'number' ||
      !Number.isSafeInteger(command.segments) ||
      (command.segments as number) < MIN_AXIAL_SEGMENTS ||
      (command.segments as number) > MAX_AXIAL_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be a safe integer in the ${MIN_AXIAL_SEGMENTS}-${MAX_AXIAL_SEGMENTS} range`,
        ),
      )
    }
    if (shape !== 'frustum') {
      if (!('steps' in command)) {
        issues.push(issue('missing-field', `${path}.steps`, commandIndex, 'steps', 'missing steps'))
      } else if (
        typeof command.steps !== 'number' ||
        !Number.isSafeInteger(command.steps) ||
        (command.steps as number) < MIN_AXIAL_STEPS ||
        (command.steps as number) > MAX_AXIAL_STEPS
      ) {
        issues.push(
          issue(
            'invalid-segments',
            `${path}.steps`,
            commandIndex,
            'steps',
            `expected steps to be a safe integer in the ${MIN_AXIAL_STEPS}-${MAX_AXIAL_STEPS} range`,
          ),
        )
      }
    }
  }

  if (shape === 'airfoil') {
    // Airfoil dimensions live in chord/thickness/camber/span/tipScale:
    // width/depth/height belong to other variants here.
    for (const field of ['width', 'depth', 'height'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.${field}`,
            commandIndex,
            field,
            `field ${field} does not belong to shape "${shape}"`,
          ),
        )
      }
    }
    const positiveField = (field: 'chord' | 'thickness' | 'span' | 'tipScale'): void => {
      if (!(field in command)) {
        issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
        return
      }
      if (!isFiniteNumber(command[field]) || (command[field] as number) <= 0) {
        issues.push(
          issue(
            'invalid-dimensions',
            `${path}.${field}`,
            commandIndex,
            field,
            `expected ${field} to be a finite number greater than 0`,
          ),
        )
      }
    }
    positiveField('chord')
    positiveField('thickness')
    positiveField('span')
    positiveField('tipScale')
    if (!('camber' in command)) {
      issues.push(issue('missing-field', `${path}.camber`, commandIndex, 'camber', 'missing camber'))
    } else if (!isFiniteNumber(command.camber)) {
      issues.push(
        issue(
          'invalid-dimensions',
          `${path}.camber`,
          commandIndex,
          'camber',
          'expected camber to be a finite number (signed; 0 is symmetric)',
        ),
      )
    }
    if (!('segments' in command)) {
      issues.push(issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'))
    } else if (
      typeof command.segments !== 'number' ||
      !Number.isSafeInteger(command.segments) ||
      (command.segments as number) < MIN_AIRFOIL_SEGMENTS ||
      (command.segments as number) > MAX_AIRFOIL_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be a safe integer in the ${MIN_AIRFOIL_SEGMENTS}-${MAX_AIRFOIL_SEGMENTS} range`,
        ),
      )
    }
  }

  if (shape === 'helix') {
    // Helix dimensions live in radius/pitch/turns/tubeRadius/steps/
    // segments: width/depth belong to other variants here (height is
    // already cross-variant above).
    for (const field of ['width', 'depth'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.${field}`,
            commandIndex,
            field,
            `field ${field} does not belong to shape "${shape}"`,
          ),
        )
      }
    }
    const positiveField = (field: 'radius' | 'tubeRadius' | 'turns'): void => {
      if (!(field in command)) {
        issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
        return
      }
      if (!isFiniteNumber(command[field]) || (command[field] as number) <= 0) {
        issues.push(
          issue(
            'invalid-dimensions',
            `${path}.${field}`,
            commandIndex,
            field,
            `expected ${field} to be a finite number greater than 0`,
          ),
        )
      }
    }
    positiveField('radius')
    positiveField('tubeRadius')
    positiveField('turns')
    if (!('pitch' in command)) {
      issues.push(issue('missing-field', `${path}.pitch`, commandIndex, 'pitch', 'missing pitch'))
    } else if (!isFiniteNumber(command.pitch) || (command.pitch as number) === 0) {
      issues.push(
        issue(
          'invalid-dimensions',
          `${path}.pitch`,
          commandIndex,
          'pitch',
          'expected pitch to be a finite nonzero number (signed; the sign sets handedness)',
        ),
      )
    }
    let stepsValid = false
    if (!('steps' in command)) {
      issues.push(issue('missing-field', `${path}.steps`, commandIndex, 'steps', 'missing steps'))
    } else if (
      typeof command.steps !== 'number' ||
      !Number.isSafeInteger(command.steps) ||
      (command.steps as number) < MIN_HELIX_STEPS ||
      (command.steps as number) > MAX_HELIX_STEPS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.steps`,
          commandIndex,
          'steps',
          `expected steps to be a safe integer in the ${MIN_HELIX_STEPS}-${MAX_HELIX_STEPS} range`,
        ),
      )
    } else {
      stepsValid = true
    }
    if (stepsValid && isFiniteNumber(command.turns) && (command.turns as number) > 0) {
      const turns = command.turns as number
      if ((command.steps as number) < MIN_HELIX_STEPS_PER_TURN * turns) {
        issues.push(
          issue(
            'invalid-segments',
            `${path}.steps`,
            commandIndex,
            'steps',
            `expected at least ${MIN_HELIX_STEPS_PER_TURN} intervals per turn for ${turns} turns (steps >= ${MIN_HELIX_STEPS_PER_TURN * turns}); got ${String(command.steps)}`,
          ),
        )
      }
    }
    if (!('segments' in command)) {
      issues.push(issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'))
    } else if (
      typeof command.segments !== 'number' ||
      !Number.isSafeInteger(command.segments) ||
      (command.segments as number) < MIN_HELIX_SEGMENTS ||
      (command.segments as number) > MAX_HELIX_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be a safe integer in the ${MIN_HELIX_SEGMENTS}-${MAX_HELIX_SEGMENTS} range`,
        ),
      )
    }
  }

  if (shape === 'annular-sector') {
    // Annular-sector dimensions live in innerRadius/outerRadius/
    // height/spanDegrees/segments: width/depth belong to other
    // variants here (height is shared with several, so the
    // cross-variant pass above already allows it).
    for (const field of ['width', 'depth'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.${field}`,
            commandIndex,
            field,
            `field ${field} does not belong to shape "${shape}"`,
          ),
        )
      }
    }
    const positiveField = (field: 'innerRadius' | 'outerRadius' | 'height'): boolean => {
      if (!(field in command)) {
        issues.push(issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`))
        return false
      }
      if (!isFiniteNumber(command[field]) || (command[field] as number) <= 0) {
        issues.push(
          issue(
            'invalid-dimensions',
            `${path}.${field}`,
            commandIndex,
            field,
            `expected ${field} to be a finite number greater than 0`,
          ),
        )
        return false
      }
      return true
    }
    const innerOk = positiveField('innerRadius')
    const outerOk = positiveField('outerRadius')
    positiveField('height')
    if (innerOk && outerOk) {
      const innerRadius = command.innerRadius as number
      const outerRadius = command.outerRadius as number
      if (!(outerRadius > innerRadius)) {
        issues.push(
          issue(
            'invalid-dimensions',
            `${path}.outerRadius`,
            commandIndex,
            'outerRadius',
            `expected outerRadius greater than innerRadius (${innerRadius}); got ${outerRadius}`,
          ),
        )
      }
    }
    let spanValid = false
    if (!('spanDegrees' in command)) {
      issues.push(issue('missing-field', `${path}.spanDegrees`, commandIndex, 'spanDegrees', 'missing spanDegrees'))
    } else if (
      !isFiniteNumber(command.spanDegrees) ||
      (command.spanDegrees as number) <= 0 ||
      (command.spanDegrees as number) > 360
    ) {
      issues.push(
        issue(
          'invalid-dimensions',
          `${path}.spanDegrees`,
          commandIndex,
          'spanDegrees',
          'expected spanDegrees to be a finite number in the (0, 360] range',
        ),
      )
    } else {
      spanValid = true
    }
    let segmentsValid = false
    if (!('segments' in command)) {
      issues.push(issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'))
    } else if (
      typeof command.segments !== 'number' ||
      !Number.isSafeInteger(command.segments) ||
      (command.segments as number) < MIN_ANNULAR_SEGMENTS ||
      (command.segments as number) > MAX_ANNULAR_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be a safe integer in the ${MIN_ANNULAR_SEGMENTS}-${MAX_ANNULAR_SEGMENTS} range`,
        ),
      )
    } else {
      segmentsValid = true
    }
    if (spanValid && segmentsValid) {
      const spanDegrees = command.spanDegrees as number
      const segments = command.segments as number
      const interval = spanDegrees / segments
      if (!(interval < 180)) {
        issues.push(
          issue(
            'invalid-segments',
            `${path}.segments`,
            commandIndex,
            'segments',
            `expected each angular interval strictly below 180 degrees (spanDegrees/segments = ${interval}); increase segments`,
          ),
        )
      }
    }
    if ('contour' in command) {
      const contourIssue = validateAnnularContour(command.contour)
      if (contourIssue !== null) {
        const codeByReason = {
          'invalid-contour': 'invalid-contour',
          'invalid-radial': 'invalid-contour-radial',
          'invalid-axial': 'invalid-contour-axial',
          'degenerate-segment': 'degenerate-contour',
          'degenerate-bore': 'degenerate-bore',
          'degenerate-contour': 'degenerate-contour',
          'self-intersecting': 'self-intersecting-contour',
        } as const
        let issuePath = `${path}.contour`
        let issueField = 'contour'
        if (contourIssue.pointIndex !== undefined) {
          const coordinate =
            contourIssue.reason === 'invalid-radial'
              ? '.radial'
              : contourIssue.reason === 'invalid-axial'
                ? '.axial'
                : ''
          issuePath = `${path}.contour[${contourIssue.pointIndex}]${coordinate}`
          issueField = `contour[${contourIssue.pointIndex}]${coordinate}`
        }
        issues.push(
          issue(
            codeByReason[contourIssue.reason],
            issuePath,
            commandIndex,
            issueField,
            contourIssue.message,
          ),
        )
      }
    }
    if ('recipe' in command && typeof command.recipe !== 'boolean') {
      issues.push(
        issue(
          'invalid-recipe',
          `${path}.recipe`,
          commandIndex,
          'recipe',
          'expected a boolean recipe opt-in',
        ),
      )
    }
  } else if ('recipe' in command) {
    issues.push(
      issue(
        'unknown-field',
        `${path}.recipe`,
        commandIndex,
        'recipe',
        'field recipe belongs to shape "annular-sector" only',
      ),
    )
  }

  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue(
        'invalid-smooth-shading',
        `${path}.smoothShading`,
        commandIndex,
        'smoothShading',
        'expected a boolean smoothShading value',
      ),
    )
  }
}

function validateLatheProfile(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, LATHE_PROFILE_FIELDS, path, commandIndex, issues)
  const invalid = (field: string) => issues.push(issue('invalid-mesh', path + '.' + field,
    commandIndex, field, 'Invalid lathe profile option ' + field))
  if ('replaceExisting' in command && (typeof command.replaceExisting !== 'boolean' ||
      (command.replaceExisting && (typeof command.partId !== 'string' ||
        ['rotation','name','parentGroupId','scale'].some(key => key in command))))) invalid('replaceExisting')
  if ('bandColors' in command) {
    if (!Array.isArray(command.bandColors) || command.bandColors.length < 2 || command.bandColors.length > 32)
      invalid('bandColors')
    else command.bandColors.forEach((color, i) => validateColor(color, path + '.bandColors[' + i + ']', commandIndex, issues, 'bandColors'))
  }
  if ('copies' in command && (typeof command.copies !== 'number' || !Number.isSafeInteger(command.copies) ||
      command.copies < 1 || command.copies > 64 || (command.copies > 1 && !command.spacing))) invalid('copies')
  if ('spacing' in command) {
    if (!isRecord(command.spacing) || !Object.values(command.spacing).some(n => isFiniteNumber(n) && n !== 0)) invalid('spacing')
    else validateStrictVec3(command.spacing, path + '.spacing', commandIndex, 'spacing', issues)
  }
  if ('heightVariation' in command && (!isFiniteNumber(command.heightVariation) ||
      command.heightVariation < 0 || command.heightVariation > 0.9)) invalid('heightVariation')

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  if (!('profile' in command)) {
    issues.push(
      issue('missing-field', `${path}.profile`, commandIndex, 'profile', 'missing profile'),
    )
  } else {
    const profileIssue = validateLatheProfilePoints(command.profile)
    if (profileIssue !== null) {
      const codeByReason = {
        'invalid-profile': 'invalid-lathe-profile',
        'invalid-radius': 'invalid-lathe-radius',
        'invalid-height': 'invalid-lathe-height',
        'interior-pole': 'invalid-lathe-pole',
        'degenerate-segment': 'degenerate-lathe-segment',
        'self-intersecting': 'self-intersecting-lathe-profile',
      } as const
      let issuePath = `${path}.profile`
      let issueField = 'profile'
      if (profileIssue.pointIndex !== undefined) {
        if (profileIssue.reason === 'invalid-radius' || profileIssue.reason === 'interior-pole') {
          issuePath = `${path}.profile[${profileIssue.pointIndex}].radius`
          issueField = `profile[${profileIssue.pointIndex}].radius`
        } else if (profileIssue.reason === 'invalid-height') {
          issuePath = `${path}.profile[${profileIssue.pointIndex}].height`
          issueField = `profile[${profileIssue.pointIndex}].height`
        } else if (profileIssue.reason === 'degenerate-segment') {
          issuePath = `${path}.profile[${profileIssue.pointIndex}]`
          issueField = `profile[${profileIssue.pointIndex}]`
        } else {
          // Malformed point: address the first missing/unknown key when the
          // message names one, else the point itself.
          const point = Array.isArray(command.profile)
            ? (command.profile[profileIssue.pointIndex] as Record<string, unknown> | undefined)
            : undefined
          let subField: string | null = null
          if (point !== undefined && typeof point === 'object' && point !== null) {
            const keys = Object.keys(point)
            subField =
              keys.find((key) => key !== 'radius' && key !== 'height') ??
              (keys.includes('radius') && keys.includes('height') ? null : keys.includes('radius') ? 'height' : 'radius')
          }
          if (subField !== null) {
            issuePath = `${path}.profile[${profileIssue.pointIndex}].${subField}`
            issueField = `profile[${profileIssue.pointIndex}].${subField}`
          } else {
            issuePath = `${path}.profile[${profileIssue.pointIndex}]`
            issueField = `profile[${profileIssue.pointIndex}]`
          }
        }
      }
      issues.push(
        issue(codeByReason[profileIssue.reason], issuePath, commandIndex, issueField, profileIssue.message),
      )
    }
  }

  if (!('segments' in command)) {
    issues.push(
      issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'),
    )
  } else if (
    typeof command.segments !== 'number' ||
    !Number.isSafeInteger(command.segments) ||
    command.segments < MIN_LATHE_SEGMENTS ||
    command.segments > MAX_LATHE_SEGMENTS
  ) {
    issues.push(
      issue(
        'invalid-segments',
        `${path}.segments`,
        commandIndex,
        'segments',
        `expected segments to be a safe integer in the ${MIN_LATHE_SEGMENTS}-${MAX_LATHE_SEGMENTS} range`,
      ),
    )
  }

  if ('closed' in command && typeof command.closed !== 'boolean') {
    issues.push(
      issue(
        'invalid-lathe-closure',
        `${path}.closed`,
        commandIndex,
        'closed',
        'expected a boolean closed value',
      ),
    )
  }
  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue('invalid-smooth-shading', `${path}.smoothShading`, commandIndex, 'smoothShading', 'expected a boolean smoothShading value'),
    )
  }
}

/**
 * Shared `sectionAxis` hint validation for `sweep-profile` and
 * `extrude-profile` (VUB.2): an exact finite nonzero {x, y, z} direction.
 * When the path/offset is valid enough to yield an initial tangent, a
 * hint with no component in the first section plane (parallel to the
 * tangent) rejects as `invalid-section-axis` at `sectionAxis`; the
 * builder re-checks with the same shared epsilon.
 */
function validateSectionAxisHint(
  value: unknown,
  initialTangent: null | { x: number; y: number; z: number },
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      issue(
        'invalid-section-axis',
        path,
        commandIndex,
        'sectionAxis',
        'expected a { x, y, z } sectionAxis direction object',
      ),
    )
    return
  }
  for (const key of Object.keys(value)) {
    if (!['x', 'y', 'z'].includes(key)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${key}`,
          commandIndex,
          'sectionAxis',
          `unknown field "${key}"`,
        ),
      )
    }
  }
  let allFinite = true
  let nonzero = false
  for (const axis of ['x', 'y', 'z'] as const) {
    const component = value[axis]
    if (!isFiniteNumber(component)) {
      allFinite = false
      issues.push(
        issue(
          'invalid-section-axis',
          `${path}.${axis}`,
          commandIndex,
          'sectionAxis',
          `expected sectionAxis.${axis} to be a finite number`,
        ),
      )
    } else if (component !== 0) {
      nonzero = true
    }
  }
  if (!allFinite) return
  if (!nonzero) {
    issues.push(
      issue(
        'invalid-section-axis',
        path,
        commandIndex,
        'sectionAxis',
        'expected a nonzero sectionAxis direction; omit the hint for the legacy frame',
      ),
    )
    return
  }
  if (initialTangent !== null) {
    const hint = value as { x: number; y: number; z: number }
    if (sweepSectionAxisIsParallel(hint, initialTangent)) {
      issues.push(
        issue(
          'invalid-section-axis',
          path,
          commandIndex,
          'sectionAxis',
          'sectionAxis is parallel to the initial sweep tangent; it has no component in the first section plane',
        ),
      )
    }
  }
}

function validateSweepProfile(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SWEEP_PROFILE_FIELDS, path, commandIndex, issues)

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  const closed = command.closed === true

  // Map one point-list validator issue to a concrete sub-path/field.
  const pointPath = (
    listName: string,
    list: unknown,
    pointIndex: number,
    coordinate: string | undefined,
    axes: readonly string[],
  ): [string, string] => {
    if (coordinate !== undefined) {
      return [
        `${path}.${listName}[${pointIndex}].${coordinate}`,
        `${listName}[${pointIndex}].${coordinate}`,
      ]
    }
    const point = Array.isArray(list)
      ? (list[pointIndex] as Record<string, unknown> | undefined)
      : undefined
    if (point !== undefined && typeof point === 'object' && point !== null) {
      const keys = Object.keys(point)
      const subField =
        keys.find((key) => !axes.includes(key)) ??
        (axes.every((axis) => keys.includes(axis))
          ? null
          : (axes.find((axis) => !keys.includes(axis)) ?? null))
      if (subField !== null) {
        return [
          `${path}.${listName}[${pointIndex}].${subField}`,
          `${listName}[${pointIndex}].${subField}`,
        ]
      }
    }
    return [`${path}.${listName}[${pointIndex}]`, `${listName}[${pointIndex}]`]
  }

  if (!('path' in command)) {
    issues.push(
      issue('missing-field', `${path}.path`, commandIndex, 'path', 'missing path'),
    )
  } else {
    const pathIssue = validateSweepPathPoints(command.path, closed)
    if (pathIssue !== null) {
      const codeByReason = {
        'invalid-path': 'invalid-sweep-path',
        'degenerate-path': 'degenerate-sweep-path',
        'reversed-path': 'reversed-sweep-path',
      } as const
      let issuePath = `${path}.path`
      let issueField = 'path'
      if (pathIssue.pointIndex !== undefined) {
        if (pathIssue.reason === 'invalid-path') {
          ;[issuePath, issueField] = pointPath(
            'path', command.path, pathIssue.pointIndex, pathIssue.coordinate, ['x', 'y', 'z'],
          )
        } else {
          issuePath = `${path}.path[${pathIssue.pointIndex}]`
          issueField = `path[${pathIssue.pointIndex}]`
        }
      }
      issues.push(
        issue(codeByReason[pathIssue.reason], issuePath, commandIndex, issueField, pathIssue.message),
      )
    }
  }

  if (!('section' in command)) {
    issues.push(
      issue('missing-field', `${path}.section`, commandIndex, 'section', 'missing section'),
    )
  } else {
    const sectionIssue = validateSweepSectionPoints(command.section)
    if (sectionIssue !== null) {
      const codeByReason = {
        'invalid-section': 'invalid-sweep-section',
        'degenerate-section': 'degenerate-sweep-section',
        'self-intersecting-section': 'self-intersecting-sweep-section',
      } as const
      let issuePath = `${path}.section`
      let issueField = 'section'
      if (sectionIssue.pointIndex !== undefined) {
        if (sectionIssue.reason === 'invalid-section') {
          ;[issuePath, issueField] = pointPath(
            'section', command.section, sectionIssue.pointIndex, sectionIssue.coordinate, ['x', 'y'],
          )
        } else {
          issuePath = `${path}.section[${sectionIssue.pointIndex}]`
          issueField = `section[${sectionIssue.pointIndex}]`
        }
      }
      issues.push(
        issue(codeByReason[sectionIssue.reason], issuePath, commandIndex, issueField, sectionIssue.message),
      )
    }
  }

  // VUB.2: optional section-axis hint for the initial frame. The
  // parallel check runs against the SAME effective path the planner will
  // build: a spline path is arc-length resampled first (the validated
  // spline fields only), so the first sampled chord — not just the
  // authored first segment — defines the tangent the builder uses.
  if ('sectionAxis' in command) {
    const pathValid =
      Array.isArray(command.path) &&
      validateSweepPathPoints(command.path as Vec3[], closed) === null
    let initialTangent: Vec3 | null = null
    if (pathValid) {
      let effectivePath = command.path as Vec3[]
      try {
        effectivePath = resolveSweepPath(command.path as Vec3[], {
          pathInterpolation: command.pathInterpolation as
            | SweepPathInterpolationMode
            | undefined,
          steps: command.steps as number | undefined,
          closed,
        })
      } catch {
        // Invalid spline pairing is reported by the S04 checks below;
        // fall back to the authored polyline for the tangent.
      }
      initialTangent = sweepInitialTangent(effectivePath, closed)
    }
    validateSectionAxisHint(
      command.sectionAxis,
      initialTangent,
      `${path}.sectionAxis`,
      commandIndex,
      issues,
    )
  }

  // S04 spline sampling: pathInterpolation + steps are required
  // together, open paths only in v1; without both the legacy polyline
  // (including closed sweeps) is unchanged.
  const hasPathInterpolation = 'pathInterpolation' in command
  const hasSteps = 'steps' in command
  if (
    hasPathInterpolation &&
    !(SWEEP_PATH_INTERPOLATION_VALUES as readonly string[]).includes(command.pathInterpolation as string)
  ) {
    issues.push(
      issue(
        'invalid-sweep-path-interpolation',
        `${path}.pathInterpolation`,
        commandIndex,
        'pathInterpolation',
        `expected pathInterpolation to be one of ${SWEEP_PATH_INTERPOLATION_VALUES.join(', ')}`,
      ),
    )
  }
  if (
    hasSteps &&
    (typeof command.steps !== 'number' ||
      !Number.isSafeInteger(command.steps) ||
      command.steps < MIN_SPLINE_SWEEP_STEPS ||
      command.steps > MAX_SPLINE_SWEEP_STEPS)
  ) {
    issues.push(
      issue(
        'invalid-sweep-path-steps',
        `${path}.steps`,
        commandIndex,
        'steps',
        `expected steps to be a safe integer in the ${MIN_SPLINE_SWEEP_STEPS}-${MAX_SPLINE_SWEEP_STEPS} range`,
      ),
    )
  }
  if (hasPathInterpolation && !hasSteps) {
    issues.push(
      issue(
        'invalid-sweep-path-steps',
        `${path}.steps`,
        commandIndex,
        'steps',
        'steps is required when pathInterpolation is present',
      ),
    )
  }
  if (hasSteps && !hasPathInterpolation) {
    issues.push(
      issue(
        'invalid-sweep-path-interpolation',
        `${path}.pathInterpolation`,
        commandIndex,
        'pathInterpolation',
        'pathInterpolation is required when steps is present',
      ),
    )
  }
  if (closed && (hasPathInterpolation || hasSteps)) {
    if (hasPathInterpolation) {
      issues.push(
        issue(
          'invalid-sweep-path-interpolation',
          `${path}.pathInterpolation`,
          commandIndex,
          'pathInterpolation',
          'pathInterpolation is not supported on a closed sweep in v1; omit it (and steps) for the legacy closed polyline',
        ),
      )
    } else {
      issues.push(
        issue(
          'invalid-sweep-path-steps',
          `${path}.steps`,
          commandIndex,
          'steps',
          'steps is not supported on a closed sweep in v1; omit it (and pathInterpolation) for the legacy closed polyline',
        ),
      )
    }
  }

  if ('closed' in command && typeof command.closed !== 'boolean') {
    issues.push(
      issue(
        'invalid-sweep-closure',
        `${path}.closed`,
        commandIndex,
        'closed',
        'expected a boolean closed value',
      ),
    )
  }
  if ('caps' in command && typeof command.caps !== 'boolean') {
    issues.push(
      issue(
        'invalid-sweep-caps',
        `${path}.caps`,
        commandIndex,
        'caps',
        'expected a boolean caps value',
      ),
    )
  }
  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue('invalid-smooth-shading', `${path}.smoothShading`, commandIndex, 'smoothShading', 'expected a boolean smoothShading value'),
    )
  }
}

function validateWrapAround(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, WRAP_AROUND_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'detailPartId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'cylinderPartId', issues)

  if (!('idPrefix' in command)) {
    issues.push(
      issue('missing-field', `${path}.idPrefix`, commandIndex, 'idPrefix', 'missing idPrefix'),
    )
  } else {
    validateStableId(command.idPrefix, `${path}.idPrefix`, commandIndex, 'idPrefix', issues)
  }

  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if (!('startAngleDegrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.startAngleDegrees`,
        commandIndex,
        'startAngleDegrees',
        'missing startAngleDegrees',
      ),
    )
  } else if (!isFiniteNumber(command.startAngleDegrees)) {
    issues.push(
      issue(
        'invalid-wrap-range',
        `${path}.startAngleDegrees`,
        commandIndex,
        'startAngleDegrees',
        'expected startAngleDegrees to be a finite number',
      ),
    )
  }

  if (!('sweepDegrees' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.sweepDegrees`,
        commandIndex,
        'sweepDegrees',
        'missing sweepDegrees',
      ),
    )
  } else if (
    !isFiniteNumber(command.sweepDegrees) ||
    command.sweepDegrees <= 0 ||
    command.sweepDegrees > 360
  ) {
    issues.push(
      issue(
        'invalid-wrap-range',
        `${path}.sweepDegrees`,
        commandIndex,
        'sweepDegrees',
        'expected sweepDegrees to be a finite number in (0, 360]',
      ),
    )
  }

  if ('axialOffset' in command && !isFiniteNumber(command.axialOffset)) {
    issues.push(
      issue(
        'invalid-wrap-range',
        `${path}.axialOffset`,
        commandIndex,
        'axialOffset',
        'expected axialOffset to be a finite number',
      ),
    )
  }
}

function validatePanelizeQuad(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PANELIZE_QUAD_FIELDS, path, commandIndex, issues)
  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'faceId', issues)

  if (!('groupId' in command)) {
    issues.push(
      issue('missing-field', `${path}.groupId`, commandIndex, 'groupId', 'missing groupId'),
    )
  } else {
    validateStableId(command.groupId, `${path}.groupId`, commandIndex, 'groupId', issues)
  }
  if ('groupName' in command) {
    const groupName = command.groupName
    if (
      typeof groupName !== 'string' ||
      groupName.trim().length === 0 ||
      [...groupName].length > 120
    ) {
      issues.push(
        issue(
          'invalid-name',
          `${path}.groupName`,
          commandIndex,
          'groupName',
          'expected a nonblank groupName of at most 120 code points',
        ),
      )
    }
  }

  for (const field of ['rows', 'columns'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else if (
      !Number.isSafeInteger(command[field]) ||
      (command[field] as number) < 1 ||
      (command[field] as number) > 64
    ) {
      issues.push(
        issue(
          'invalid-panel-grid',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be an integer in the 1-64 range`,
        ),
      )
    }
  }

  if (!('gap' in command)) {
    issues.push(
      issue('missing-field', `${path}.gap`, commandIndex, 'gap', 'missing gap'),
    )
  } else if (!isFiniteNumber(command.gap) || command.gap < 0 || command.gap >= 0.5) {
    issues.push(
      issue(
        'invalid-panel-gap',
        `${path}.gap`,
        commandIndex,
        'gap',
        'expected gap to be a finite cell fraction in [0, 0.5)',
      ),
    )
  }

  if (!('thickness' in command)) {
    issues.push(
      issue('missing-field', `${path}.thickness`, commandIndex, 'thickness', 'missing thickness'),
    )
  } else if (!isFiniteNumber(command.thickness) || command.thickness < 0) {
    issues.push(
      issue(
        'invalid-panel-thickness',
        `${path}.thickness`,
        commandIndex,
        'thickness',
        'expected thickness to be a finite nonnegative number',
      ),
    )
  }
}

function validateExtrudeProfile(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, EXTRUDE_PROFILE_FIELDS, path, commandIndex, issues)

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  if (!('outline' in command)) {
    issues.push(
      issue('missing-field', `${path}.outline`, commandIndex, 'outline', 'missing outline'),
    )
  } else {
    const outlineIssue = validateSweepSectionPoints(command.outline)
    if (outlineIssue !== null) {
      const codeByReason = {
        'invalid-section': 'invalid-sweep-section',
        'degenerate-section': 'degenerate-sweep-section',
        'self-intersecting-section': 'self-intersecting-sweep-section',
      } as const
      let issuePath = `${path}.outline`
      let issueField = 'outline'
      if (outlineIssue.pointIndex !== undefined) {
        if (outlineIssue.reason === 'invalid-section' && outlineIssue.coordinate !== undefined) {
          issuePath = `${path}.outline[${outlineIssue.pointIndex}].${outlineIssue.coordinate}`
          issueField = `outline[${outlineIssue.pointIndex}].${outlineIssue.coordinate}`
        } else {
          issuePath = `${path}.outline[${outlineIssue.pointIndex}]`
          issueField = `outline[${outlineIssue.pointIndex}]`
        }
      }
      issues.push(
        issue(codeByReason[outlineIssue.reason], issuePath, commandIndex, issueField, outlineIssue.message),
      )
    }
  }

  if (!('offset' in command)) {
    issues.push(
      issue('missing-field', `${path}.offset`, commandIndex, 'offset', 'missing offset'),
    )
  } else if (!isRecord(command.offset)) {
    issues.push(
      issue(
        'invalid-extrusion-offset',
        `${path}.offset`,
        commandIndex,
        'offset',
        'expected an { x, y, z } offset object',
      ),
    )
  } else {
    const offset = command.offset
    for (const key of Object.keys(offset)) {
      if (!['x', 'y', 'z'].includes(key)) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.offset.${key}`,
            commandIndex,
            'offset',
            `unknown field "${key}"`,
          ),
        )
      }
    }
    let nonzero = false
    for (const axis of ['x', 'y', 'z'] as const) {
      const value = offset[axis]
      if (!isFiniteNumber(value)) {
        issues.push(
          issue(
            'invalid-extrusion-offset',
            `${path}.offset.${axis}`,
            commandIndex,
            'offset',
            `expected offset.${axis} to be a finite number`,
          ),
        )
      } else if (value !== 0) {
        nonzero = true
      }
    }
    if (!nonzero && ['x', 'y', 'z'].every((axis) => isFiniteNumber(offset[axis]))) {
      issues.push(
        issue(
          'invalid-extrusion-offset',
          `${path}.offset`,
          commandIndex,
          'offset',
          'expected a nonzero extrusion offset',
        ),
      )
    }
  }

  // VUB.2: optional section-axis hint for the initial frame (the origin
  // ring plane is perpendicular to `offset`).
  if ('sectionAxis' in command) {
    const offset = isRecord(command.offset) ? command.offset : null
    const offsetValid =
      offset !== null &&
      ['x', 'y', 'z'].every((axis) => isFiniteNumber(offset[axis])) &&
      ['x', 'y', 'z'].some((axis) => offset[axis] !== 0)
    const initialTangent = offsetValid
      ? sweepInitialTangent(
          [
            { x: 0, y: 0, z: 0 },
            {
              x: offset.x as number,
              y: offset.y as number,
              z: offset.z as number,
            },
          ],
          false,
        )
      : null
    validateSectionAxisHint(
      command.sectionAxis,
      initialTangent,
      `${path}.sectionAxis`,
      commandIndex,
      issues,
    )
  }

  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue('invalid-smooth-shading', `${path}.smoothShading`, commandIndex, 'smoothShading', 'expected a boolean smoothShading value'),
    )
  }
}

function validateCreatePaintSheet(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_PAINT_SHEET_FIELDS, path, commandIndex, issues)

  if (!('textureId' in command)) {
    issues.push(
      issue('missing-field', `${path}.textureId`, commandIndex, 'textureId', 'missing textureId'),
    )
  } else {
    validateStableId(command.textureId, `${path}.textureId`, commandIndex, 'textureId', issues)
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'faceId', issues)

  const dimensionValid = { width: false, height: false }
  for (const field of ['width', 'height'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else if (
      !Number.isSafeInteger(command[field]) ||
      (command[field] as number) < 1 ||
      (command[field] as number) > MAX_SHEET_DIMENSION
    ) {
      issues.push(
        issue(
          'invalid-sheet-size',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be an integer in the 1-${MAX_SHEET_DIMENSION} range`,
        ),
      )
    } else {
      dimensionValid[field] = true
    }
  }
  if (
    dimensionValid.width &&
    dimensionValid.height &&
    (command.width as number) * (command.height as number) > MAX_SHEET_PIXELS
  ) {
    issues.push(
      issue(
        'invalid-sheet-size',
        `${path}.height`,
        commandIndex,
        'height',
        `expected width × height to be at most ${MAX_SHEET_PIXELS} pixels`,
      ),
    )
  }

  if (!('background' in command)) {
    issues.push(
      issue('missing-field', `${path}.background`, commandIndex, 'background', 'missing background'),
    )
  } else {
    validateColor(command.background, `${path}.background`, commandIndex, issues, 'background')
  }
}

function validateAllocateFaceRegion(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ALLOCATE_FACE_REGION_FIELDS, path, commandIndex, issues)

  if (!('textureId' in command)) {
    issues.push(
      issue('missing-field', `${path}.textureId`, commandIndex, 'textureId', 'missing textureId'),
    )
  } else {
    validateStableId(command.textureId, `${path}.textureId`, commandIndex, 'textureId', issues)
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)
  validateRequiredReferenceId(command, path, commandIndex, 'faceId', issues)

  const dimensionValid = { width: false, height: false }
  for (const field of ['width', 'height'] as const) {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
    } else if (
      !Number.isSafeInteger(command[field]) ||
      (command[field] as number) < 1 ||
      (command[field] as number) > MAX_SHEET_DIMENSION
    ) {
      issues.push(
        issue(
          'invalid-sheet-size',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected ${field} to be an integer in the 1-${MAX_SHEET_DIMENSION} range`,
        ),
      )
    } else {
      dimensionValid[field] = true
    }
  }
  if (
    dimensionValid.width &&
    dimensionValid.height &&
    (command.width as number) * (command.height as number) > MAX_SHEET_PIXELS
  ) {
    issues.push(
      issue(
        'invalid-sheet-size',
        `${path}.height`,
        commandIndex,
        'height',
        `expected width × height to be at most ${MAX_SHEET_PIXELS} pixels`,
      ),
    )
  }

  if (!('background' in command)) {
    issues.push(
      issue('missing-field', `${path}.background`, commandIndex, 'background', 'missing background'),
    )
  } else {
    validateColor(command.background, `${path}.background`, commandIndex, issues, 'background')
  }
}


function validateProjectUv(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PROJECT_UV_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('faceIds' in command)) {
    issues.push(
      issue('missing-field', `${path}.faceIds`, commandIndex, 'faceIds', 'missing faceIds'),
    )
  } else if (!Array.isArray(command.faceIds) || command.faceIds.length === 0) {
    issues.push(
      issue(
        'invalid-face-ids',
        `${path}.faceIds`,
        commandIndex,
        'faceIds',
        'expected a nonempty array of stored face id strings',
      ),
    )
  } else if (command.faceIds.length > MAX_PROJECT_FACES) {
    issues.push(
      issue(
        'invalid-face-ids',
        `${path}.faceIds`,
        commandIndex,
        'faceIds',
        `expected at most ${MAX_PROJECT_FACES} face ids, received ${command.faceIds.length}`,
      ),
    )
  } else {
    const seen = new Set<string>()
    command.faceIds.forEach((faceId, faceIndex) => {
      validateReferenceId(
        faceId,
        `${path}.faceIds[${faceIndex}]`,
        commandIndex,
        'faceIds',
        issues,
      )
      if (typeof faceId === 'string') {
        if (seen.has(faceId)) {
          issues.push(
            issue(
              'invalid-face-ids',
              `${path}.faceIds[${faceIndex}]`,
              commandIndex,
              'faceIds',
              `duplicate face id "${faceId}"`,
            ),
          )
        }
        seen.add(faceId)
      }
    })
  }

  validateRequiredReferenceId(command, path, commandIndex, 'textureId', issues)

  if (!('plane' in command)) {
    issues.push(
      issue('missing-field', `${path}.plane`, commandIndex, 'plane', 'missing plane'),
    )
  } else if (
    typeof command.plane !== 'string' ||
    !(PROJECT_UV_PLANE_VALUES as readonly string[]).includes(command.plane)
  ) {
    issues.push(
      issue(
        'invalid-plane',
        `${path}.plane`,
        commandIndex,
        'plane',
        `expected one of ${PROJECT_UV_PLANE_VALUES.join(', ')}`,
      ),
    )
  }

  if (!('rect' in command)) {
    issues.push(
      issue('missing-field', `${path}.rect`, commandIndex, 'rect', 'missing rect'),
    )
  } else if (!isRecord(command.rect)) {
    issues.push(
      issue(
        'invalid-paint-region',
        `${path}.rect`,
        commandIndex,
        'rect',
        'expected a { x, y, width, height } rect object',
      ),
    )
  } else {
    const rect = command.rect
    for (const key of Object.keys(rect)) {
      if (!['x', 'y', 'width', 'height'].includes(key)) {
        issues.push(
          issue(
            'unknown-field',
            `${path}.rect.${key}`,
            commandIndex,
            'rect',
            `unknown field "${key}"`,
          ),
        )
      }
    }
    const bounds: Record<string, number> = {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    }
    for (const field of ['x', 'y', 'width', 'height'] as const) {
      if (!(field in rect)) {
        issues.push(
          issue(
            'missing-field',
            `${path}.rect.${field}`,
            commandIndex,
            'rect',
            `missing rect.${field}`,
          ),
        )
      } else if (
        !Number.isSafeInteger(rect[field]) ||
        (rect[field] as number) < bounds[field]
      ) {
        issues.push(
          issue(
            'invalid-paint-region',
            `${path}.rect.${field}`,
            commandIndex,
            'rect',
            `expected rect.${field} to be an integer >= ${bounds[field]}`,
          ),
        )
      }
    }
  }

  for (const field of ['flipU', 'flipV'] as const) {
    if (field in command && typeof command[field] !== 'boolean') {
      issues.push(
        issue(
          'invalid-flip',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected a boolean ${field} value`,
        ),
      )
    }
  }
}

function validateTransformUv(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, TRANSFORM_UV_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'partId', issues)

  if (!('faceIds' in command)) {
    issues.push(
      issue('missing-field', `${path}.faceIds`, commandIndex, 'faceIds', 'missing faceIds'),
    )
  } else if (!Array.isArray(command.faceIds) || command.faceIds.length === 0) {
    issues.push(
      issue(
        'invalid-face-ids',
        `${path}.faceIds`,
        commandIndex,
        'faceIds',
        'expected a nonempty array of stored face id strings',
      ),
    )
  } else if (command.faceIds.length > MAX_PROJECT_FACES) {
    issues.push(
      issue(
        'invalid-face-ids',
        `${path}.faceIds`,
        commandIndex,
        'faceIds',
        `expected at most ${MAX_PROJECT_FACES} face ids, received ${command.faceIds.length}`,
      ),
    )
  } else {
    const seen = new Set<string>()
    command.faceIds.forEach((faceId, faceIndex) => {
      validateReferenceId(
        faceId,
        `${path}.faceIds[${faceIndex}]`,
        commandIndex,
        'faceIds',
        issues,
      )
      if (typeof faceId === 'string') {
        if (seen.has(faceId)) {
          issues.push(
            issue(
              'invalid-face-ids',
              `${path}.faceIds[${faceIndex}]`,
              commandIndex,
              'faceIds',
              `duplicate face id "${faceId}"`,
            ),
          )
        }
        seen.add(faceId)
      }
    })
  }

  const validatePoint = (
    field: 'pivotPx' | 'scale' | 'offsetPx',
    check: (value: number, axis: 'x' | 'y') => boolean,
    expectation: (axis: 'x' | 'y') => string,
  ): void => {
    if (!(field in command)) {
      issues.push(
        issue('missing-field', `${path}.${field}`, commandIndex, field, `missing ${field}`),
      )
      return
    }
    const value = command[field]
    if (!isRecord(value)) {
      issues.push(
        issue(
          'invalid-transform',
          `${path}.${field}`,
          commandIndex,
          field,
          `expected a { x, y } ${field} object`,
        ),
      )
      return
    }
    for (const key of Object.keys(value)) {
      if (key !== 'x' && key !== 'y') {
        issues.push(
          issue(
            'unknown-field',
            `${path}.${field}.${key}`,
            commandIndex,
            field,
            `unknown field "${key}"`,
          ),
        )
      }
    }
    for (const axis of ['x', 'y'] as const) {
      if (!(axis in value) || typeof value[axis] !== 'number' || !check(value[axis] as number, axis)) {
        issues.push(
          issue(
            'invalid-transform',
            `${path}.${field}.${axis}`,
            commandIndex,
            field,
            expectation(axis),
          ),
        )
      }
    }
  }

  validatePoint(
    'pivotPx',
    (value) => Number.isFinite(value),
    (axis) => `expected pivotPx.${axis} to be a finite number`,
  )
  validatePoint(
    'scale',
    (value) => Number.isFinite(value) && value > 0 && value <= MAX_TRANSFORM_UV_SCALE,
    (axis) => `expected scale.${axis} to be a finite number in (0, ${MAX_TRANSFORM_UV_SCALE}]`,
  )
  validatePoint(
    'offsetPx',
    (value) => Number.isSafeInteger(value),
    (axis) => `expected offsetPx.${axis} to be a safe integer`,
  )

  if (!('quarterTurns' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.quarterTurns`,
        commandIndex,
        'quarterTurns',
        'missing quarterTurns',
      ),
    )
  } else if (!Number.isSafeInteger(command.quarterTurns)) {
    issues.push(
      issue(
        'invalid-transform',
        `${path}.quarterTurns`,
        commandIndex,
        'quarterTurns',
        'expected quarterTurns to be a safe integer',
      ),
    )
  }
}

function validateSetSheetLayout(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, SET_SHEET_LAYOUT_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'textureId', issues)

  let regionsValid = false
  if (!('regions' in command)) {
    issues.push(
      issue('missing-field', `${path}.regions`, commandIndex, 'regions', 'missing regions'),
    )
  } else if (!Array.isArray(command.regions)) {
    issues.push(
      issue(
        'invalid-sheet-layout',
        `${path}.regions`,
        commandIndex,
        'regions',
        'expected an array of layout region rectangles',
      ),
    )
  } else {
    regionsValid = true
    const regions = command.regions
    if (regions.length > MAX_SHEET_LAYOUT_REGIONS) {
      issues.push(
        issue(
          'invalid-sheet-layout',
          `${path}.regions`,
          commandIndex,
          'regions',
          `expected at most ${MAX_SHEET_LAYOUT_REGIONS} regions, received ${regions.length}`,
        ),
      )
      regionsValid = false
    }
    const seen = new Set<string>()
    regions.forEach((region, regionIndex) => {
      const regionPath = `${path}.regions[${regionIndex}]`
      if (!isRecord(region)) {
        issues.push(
          issue(
            'invalid-sheet-layout',
            regionPath,
            commandIndex,
            'regions',
            `expected regions[${regionIndex}] to be a {name, x, y, width, height} object`,
          ),
        )
        regionsValid = false
        return
      }
      for (const key of Object.keys(region)) {
        if (!['name', 'x', 'y', 'width', 'height'].includes(key)) {
          issues.push(
            issue(
              'unknown-field',
              `${regionPath}.${key}`,
              commandIndex,
              'regions',
              `unknown field "${key}"`,
            ),
          )
          regionsValid = false
        }
      }
      if (
        typeof region.name !== 'string' ||
        region.name.trim().length === 0 ||
        [...region.name].length > 120
      ) {
        issues.push(
          issue(
            'invalid-sheet-layout',
            `${regionPath}.name`,
            commandIndex,
            'regions',
            'expected a nonblank region name of at most 120 characters',
          ),
        )
        regionsValid = false
      } else if (seen.has(region.name)) {
        issues.push(
          issue(
            'invalid-sheet-layout',
            `${regionPath}.name`,
            commandIndex,
            'regions',
            `duplicate region name "${region.name}"`,
          ),
        )
        regionsValid = false
      } else {
        seen.add(region.name)
      }
      const bounds: Record<string, number> = { x: 0, y: 0, width: 1, height: 1 }
      for (const field of ['x', 'y', 'width', 'height'] as const) {
        if (!(field in region)) {
          issues.push(
            issue(
              'missing-field',
              `${regionPath}.${field}`,
              commandIndex,
              'regions',
              `missing regions[${regionIndex}].${field}`,
            ),
          )
          regionsValid = false
        } else if (
          !Number.isSafeInteger(region[field]) ||
          (region[field] as number) < bounds[field]
        ) {
          issues.push(
            issue(
              'invalid-paint-region',
              `${regionPath}.${field}`,
              commandIndex,
              'regions',
              `expected regions[${regionIndex}].${field} to be an integer >= ${bounds[field]}`,
            ),
          )
          regionsValid = false
        }
      }
    })
  }

  if (!('locked' in command)) {
    issues.push(
      issue('missing-field', `${path}.locked`, commandIndex, 'locked', 'missing locked'),
    )
  } else if (typeof command.locked !== 'boolean') {
    issues.push(
      issue(
        'invalid-sheet-layout',
        `${path}.locked`,
        commandIndex,
        'locked',
        'expected a boolean locked value',
      ),
    )
  } else if (command.locked === true && regionsValid && Array.isArray(command.regions) && command.regions.length === 0) {
    issues.push(
      issue(
        'invalid-sheet-layout',
        `${path}.locked`,
        commandIndex,
        'locked',
        'a locked layout requires at least one region',
      ),
    )
  }
}

/** Shared parametric/outline subdivisions validation (S02/S03). */
function validateLoftSubdivisionsField(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!('subdivisions' in command)) return
  const value = command.subdivisions
  const gapCount =
    Array.isArray(command.stations) &&
    command.stations.length >= MIN_LOFT_STATIONS &&
    command.stations.length <= MAX_LOFT_STATIONS
      ? command.stations.length - 1
      : null
  const badSubdivisions = (field: string, message: string) =>
    issues.push(
      issue('invalid-loft-subdivisions', `${path}.${field}`, commandIndex, field, message),
    )
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) {
      badSubdivisions('subdivisions', 'expected subdivisions to be a positive integer per gap')
    } else if (gapCount !== null && value * gapCount > MAX_PARAMETRIC_LOFT_INTERVALS) {
      badSubdivisions(
        'subdivisions',
        `total intervals must be 1-${MAX_PARAMETRIC_LOFT_INTERVALS}`,
      )
    }
  } else if (Array.isArray(value)) {
    let total = 0
    let shapeBad = false
    for (let i = 0; i < value.length; i += 1) {
      if (!Number.isSafeInteger(value[i]) || (value[i] as number) < 1) {
        badSubdivisions(`subdivisions[${i}]`, 'expected each subdivision count to be a positive integer')
        shapeBad = true
        break
      }
      total += value[i] as number
    }
    if (!shapeBad) {
      if (gapCount !== null && value.length !== gapCount) {
        badSubdivisions(
          'subdivisions',
          `expected one subdivision count per station gap (${gapCount}); got ${value.length}`,
        )
      } else if (total > MAX_PARAMETRIC_LOFT_INTERVALS) {
        badSubdivisions(
          'subdivisions',
          `total intervals must be 1-${MAX_PARAMETRIC_LOFT_INTERVALS}`,
        )
      }
    }
  } else {
    badSubdivisions(
      'subdivisions',
      'expected subdivisions to be a positive integer or a list of per-gap positive integers',
    )
  }
}

function validateLoftProfile(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, LOFT_PROFILE_FIELDS, path, commandIndex, issues)

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  // Variant discriminator (S02/S03): profileMode "parametric" selects
  // parametric stations, "outline" selects outline stations with
  // explicit capStart/capEnd ends; the mode fields require one of them,
  // and legacy stations reject them. Absent profileMode is exactly the
  // legacy form.
  let parametric = false
  let outline = false
  if ('profileMode' in command) {
    if (command.profileMode === 'parametric') {
      parametric = true
    } else if (command.profileMode === 'outline') {
      outline = true
    } else {
      issues.push(
        issue(
          'invalid-loft-profile-mode',
          `${path}.profileMode`,
          commandIndex,
          'profileMode',
          'expected profileMode to be "parametric" or "outline" (omit it for legacy explicit stations)',
        ),
      )
    }
  }
  if (!parametric && !outline) {
    for (const field of ['axis', 'segments', 'interpolation', 'subdivisions'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'invalid-loft-profile-mode',
            `${path}.profileMode`,
            commandIndex,
            'profileMode',
            `${field} is a parametric/outline loft field and requires profileMode "parametric" or "outline"`,
          ),
        )
      }
    }
  }
  if (parametric) {
    if ('axis' in command) {
      const value = command.axis
      if (
        typeof value !== 'string' ||
        !(EDIT_AXIS_VALUES as readonly string[]).includes(value)
      ) {
        issues.push(
          issue(
            'invalid-loft-axis',
            `${path}.axis`,
            commandIndex,
            'axis',
            `expected axis to be one of ${EDIT_AXIS_VALUES.join(', ')}`,
          ),
        )
      }
    }
    if (!('segments' in command)) {
      issues.push(
        issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'),
      )
    } else if (
      !Number.isSafeInteger(command.segments) ||
      (command.segments as number) < MIN_PARAMETRIC_LOFT_SEGMENTS ||
      (command.segments as number) > MAX_PARAMETRIC_LOFT_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be a safe integer in the ${MIN_PARAMETRIC_LOFT_SEGMENTS}-${MAX_PARAMETRIC_LOFT_SEGMENTS} range`,
        ),
      )
    }
    if ('interpolation' in command) {
      const value = command.interpolation
      if (
        typeof value !== 'string' ||
        !(PARAMETRIC_LOFT_INTERPOLATION_VALUES as readonly string[]).includes(value)
      ) {
        issues.push(
          issue(
            'invalid-loft-interpolation',
            `${path}.interpolation`,
            commandIndex,
            'interpolation',
            `expected interpolation to be one of ${PARAMETRIC_LOFT_INTERPOLATION_VALUES.join(', ')}`,
          ),
        )
      }
    }
    validateLoftSubdivisionsField(command, path, commandIndex, issues)
  }
  if (outline) {
    if ('axis' in command) {
      const value = command.axis
      if (
        typeof value !== 'string' ||
        !(EDIT_AXIS_VALUES as readonly string[]).includes(value)
      ) {
        issues.push(
          issue(
            'invalid-loft-axis',
            `${path}.axis`,
            commandIndex,
            'axis',
            `expected axis to be one of ${EDIT_AXIS_VALUES.join(', ')}`,
          ),
        )
      }
    }
    if (!('segments' in command)) {
      issues.push(
        issue('missing-field', `${path}.segments`, commandIndex, 'segments', 'missing segments'),
      )
    } else if (
      !Number.isSafeInteger(command.segments) ||
      (command.segments as number) < MIN_OUTLINE_LOFT_SEGMENTS ||
      (command.segments as number) > MAX_OUTLINE_LOFT_SEGMENTS
    ) {
      issues.push(
        issue(
          'invalid-segments',
          `${path}.segments`,
          commandIndex,
          'segments',
          `expected segments to be a safe integer in the ${MIN_OUTLINE_LOFT_SEGMENTS}-${MAX_OUTLINE_LOFT_SEGMENTS} range`,
        ),
      )
    }
    if ('interpolation' in command) {
      const value = command.interpolation
      if (
        typeof value !== 'string' ||
        !(OUTLINE_LOFT_INTERPOLATION_VALUES as readonly string[]).includes(value)
      ) {
        issues.push(
          issue(
            'invalid-loft-interpolation',
            `${path}.interpolation`,
            commandIndex,
            'interpolation',
            `expected interpolation to be one of ${OUTLINE_LOFT_INTERPOLATION_VALUES.join(', ')} (outline mode has no bézier handle outlines)`,
          ),
        )
      }
    }
    validateLoftSubdivisionsField(command, path, commandIndex, issues)
  }

  if (parametric) {
    if (!('stations' in command)) {
      issues.push(
        issue('missing-field', `${path}.stations`, commandIndex, 'stations', 'missing stations'),
      )
    } else {
      const stationsIssue = validateParametricStationList(
        command.stations,
        command.interpolation === 'bezier' ? 'bezier' : undefined,
      )
      if (stationsIssue !== null) {
        issues.push(
          issue(
            stationsIssue.code,
            `${path}.${stationsIssue.field}`,
            commandIndex,
            stationsIssue.field,
            stationsIssue.message,
          ),
        )
      }
    }
  } else if (outline) {
    if (!('stations' in command)) {
      issues.push(
        issue('missing-field', `${path}.stations`, commandIndex, 'stations', 'missing stations'),
      )
    } else {
      const stationsIssue = validateOutlineStationList(command.stations, command.segments)
      if (stationsIssue !== null) {
        issues.push(
          issue(
            stationsIssue.code,
            `${path}.${stationsIssue.field}`,
            commandIndex,
            stationsIssue.field,
            stationsIssue.message,
          ),
        )
      }
    }
  } else if (!('stations' in command)) {
    issues.push(
      issue('missing-field', `${path}.stations`, commandIndex, 'stations', 'missing stations'),
    )
  } else {
    const stationsIssue = validateLoftStations(command.stations)
    if (stationsIssue !== null) {
      const codeByReason = {
        'invalid-stations': 'invalid-loft-stations',
        'degenerate-stations': 'degenerate-loft-stations',
        'mismatched-points': 'mismatched-loft-points',
        'clockwise-section': 'clockwise-loft-section',
        'invalid-section': 'invalid-loft-section',
        'degenerate-section': 'degenerate-loft-section',
        'self-intersecting-section': 'self-intersecting-loft-section',
      } as const
      let issuePath = `${path}.stations`
      let issueField = 'stations'
      const s = stationsIssue.stationIndex
      if (s !== undefined) {
        if (stationsIssue.coordinate === 'z') {
          issuePath = `${path}.stations[${s}].z`
          issueField = `stations[${s}].z`
        } else if (stationsIssue.reason === 'mismatched-points') {
          issuePath = `${path}.stations[${s}].points`
          issueField = `stations[${s}].points`
        } else if (stationsIssue.pointIndex !== undefined && stationsIssue.coordinate !== undefined) {
          issuePath = `${path}.stations[${s}].points[${stationsIssue.pointIndex}].${stationsIssue.coordinate}`
          issueField = `stations[${s}].points[${stationsIssue.pointIndex}].${stationsIssue.coordinate}`
        } else if (stationsIssue.pointIndex !== undefined) {
          issuePath = `${path}.stations[${s}].points[${stationsIssue.pointIndex}]`
          issueField = `stations[${s}].points[${stationsIssue.pointIndex}]`
        } else if (stationsIssue.segmentIndex !== undefined) {
          issuePath = `${path}.stations[${s}].points`
          issueField = `stations[${s}].points`
        } else {
          issuePath = `${path}.stations[${s}]`
          issueField = `stations[${s}]`
        }
      }
      issues.push(
        issue(codeByReason[stationsIssue.reason], issuePath, commandIndex, issueField, stationsIssue.message),
      )
    }
  }

  // Explicit caps (S03): outline mode owns capStart/capEnd and rejects
  // the legacy boolean; legacy/parametric modes reject capStart/capEnd.
  // Supplying both forms is an invalid-loft-cap override.
  if (outline && 'caps' in command) {
    issues.push(
      issue(
        'invalid-loft-cap',
        `${path}.caps`,
        commandIndex,
        'caps',
        'caps is not supported in outline mode; use capStart/capEnd (supplying both cap forms rejects)',
      ),
    )
  }
  if (!outline) {
    for (const field of ['capStart', 'capEnd'] as const) {
      if (field in command) {
        issues.push(
          issue(
            'invalid-loft-cap',
            `${path}.${field}`,
            commandIndex,
            field,
            `${field} requires profileMode "outline"`,
          ),
        )
      }
    }
  } else {
    for (const field of ['capStart', 'capEnd'] as const) {
      if (field in command) {
        const capIssue = validateLoftCapInput(command[field], field)
        if (capIssue !== null) {
          issues.push(
            issue(capIssue.code, `${path}.${capIssue.field}`, commandIndex, capIssue.field, capIssue.message),
          )
        }
      }
    }
  }
  if ('caps' in command && typeof command.caps !== 'boolean') {
    issues.push(
      issue(
        'invalid-loft-caps',
        `${path}.caps`,
        commandIndex,
        'caps',
        'expected a boolean caps value',
      ),
    )
  }
  if ('smoothShading' in command && typeof command.smoothShading !== 'boolean') {
    issues.push(
      issue('invalid-smooth-shading', `${path}.smoothShading`, commandIndex, 'smoothShading', 'expected a boolean smoothShading value'),
    )
  }
  if (parametric) {
    if ('recipe' in command && typeof command.recipe !== 'boolean') {
      issues.push(
        issue(
          'invalid-recipe',
          `${path}.recipe`,
          commandIndex,
          'recipe',
          'expected a boolean recipe opt-in',
        ),
      )
    }
  } else if ('recipe' in command) {
    issues.push(
      issue(
        'unknown-field',
        `${path}.recipe`,
        commandIndex,
        'recipe',
        'field recipe belongs to profileMode "parametric" only',
      ),
    )
  }
}

function validateAddMesh(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ADD_MESH_FIELDS, path, commandIndex, issues)
  if ('replaceExisting' in command && (typeof command.replaceExisting !== 'boolean' ||
      (command.replaceExisting && (typeof command.partId !== 'string' ||
        ['rotation', 'scale', 'name', 'parentGroupId'].some(key => key in command))))) {
    issues.push(issue('invalid-mesh', path + '.replaceExisting', commandIndex, 'replaceExisting',
      'Replacement requires partId, its current position and no placement or name overrides'))
  }

  if (!('position' in command)) {
    issues.push(
      issue('missing-field', `${path}.position`, commandIndex, 'position', 'missing position'),
    )
  } else {
    validatePosition(command.position, `${path}.position`, commandIndex, issues)
  }
  validateOptionalCreationPartId(command, path, commandIndex, issues)
  if ('rotation' in command) {
    validateRotation(command.rotation, `${path}.rotation`, commandIndex, issues)
  }
  if ('scale' in command) {
    validateScale(command.scale, `${path}.scale`, commandIndex, issues)
  }
  if ('name' in command) {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('baseColor' in command) {
    validateColor(command.baseColor, `${path}.baseColor`, commandIndex, issues, 'baseColor')
  }
  if ('parentGroupId' in command) {
    validateNullableParentId(
      command.parentGroupId,
      `${path}.parentGroupId`,
      commandIndex,
      'parentGroupId',
      issues,
    )
  }

  // Shape only: finiteness here, coordinate bound / index range /
  // topology in the planner's shared builder (count-first). The first
  // mesh shape problem per list stops that list, mirroring the builder.
  if (!('vertices' in command)) {
    issues.push(
      issue('missing-field', `${path}.vertices`, commandIndex, 'vertices', 'missing vertices'),
    )
  } else if (!Array.isArray(command.vertices)) {
    issues.push(
      issue('invalid-mesh', `${path}.vertices`, commandIndex, 'vertices', 'expected vertices to be an array of [x, y, z] triples'),
    )
  } else {
    for (let i = 0; i < command.vertices.length; i += 1) {
      const triple: unknown = command.vertices[i]
      if (!Array.isArray(triple) || triple.length !== 3) {
        issues.push(
          issue('invalid-mesh', `${path}.vertices[${i}]`, commandIndex, `vertices[${i}]`, `expected vertices[${i}] to be an [x, y, z] triple`),
        )
        break
      }
      let bad = false
      for (let k = 0; k < 3; k += 1) {
        if (!isFiniteNumber(triple[k])) {
          issues.push(
            issue('invalid-mesh', `${path}.vertices[${i}][${k}]`, commandIndex, `vertices[${i}][${k}]`, `expected vertices[${i}][${k}] to be a finite number`),
          )
          bad = true
          break
        }
      }
      if (bad) break
    }
  }

  if (!('faces' in command)) {
    issues.push(
      issue('missing-field', `${path}.faces`, commandIndex, 'faces', 'missing faces'),
    )
  } else if (!Array.isArray(command.faces)) {
    issues.push(
      issue('invalid-mesh', `${path}.faces`, commandIndex, 'faces', 'expected faces to be an array of { indices } records'),
    )
  } else if (command.faces.length === 0) {
    issues.push(
      issue('invalid-mesh', `${path}.faces`, commandIndex, 'faces', 'expected at least one face'),
    )
  } else {
    for (let f = 0; f < command.faces.length; f += 1) {
      const before = issues.length
      const face: unknown = command.faces[f]
      const facePath = `${path}.faces[${f}]`
      if (!isRecord(face)) {
        issues.push(
          issue('invalid-mesh', facePath, commandIndex, `faces[${f}]`, `expected faces[${f}] to be an { indices } object`),
        )
        break
      }
      validateKnownFields(face, ADD_MESH_FACE_FIELDS, facePath, commandIndex, issues)
      const indices: unknown = face.indices
      if (
        !Array.isArray(indices) ||
        indices.length < MIN_MESH_FACE_INDICES ||
        indices.length > MAX_MESH_FACE_INDICES
      ) {
        issues.push(
          issue(
            'invalid-mesh',
            `${facePath}.indices`,
            commandIndex,
            `faces[${f}].indices`,
            `expected faces[${f}].indices to hold between ${MIN_MESH_FACE_INDICES} and ${MAX_MESH_FACE_INDICES} indices`,
          ),
        )
      } else {
        for (let c = 0; c < indices.length; c += 1) {
          const entry: unknown = indices[c]
          if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 0) {
            issues.push(
              issue(
                'invalid-mesh',
                `${facePath}.indices[${c}]`,
                commandIndex,
                `faces[${f}].indices[${c}]`,
                `expected faces[${f}].indices[${c}] to be a zero-based safe-integer vertex index`,
              ),
            )
            break
          }
        }
      }
      if ('baseColor' in face) {
        validateColor(face.baseColor, `${facePath}.baseColor`, commandIndex, issues, `faces[${f}].baseColor`)
      }
      if ('smoothShading' in face && typeof face.smoothShading !== 'boolean') {
        issues.push(
          issue(
            'invalid-mesh',
            `${facePath}.smoothShading`,
            commandIndex,
            `faces[${f}].smoothShading`,
            `expected faces[${f}].smoothShading to be a boolean when present`,
          ),
        )
      }
      if ('materialId' in face) {
        validateReferenceId(
          face.materialId,
          `${facePath}.materialId`,
          commandIndex,
          `faces[${f}].materialId`,
          issues,
        )
      }
      if ('mapping' in face) {
        const mappingPath = `${facePath}.mapping`
        const mappingField = `faces[${f}].mapping`
        const mapping: unknown = face.mapping
        if (!isRecord(mapping)) {
          issues.push(
            issue(
              'invalid-mesh',
              mappingPath,
              commandIndex,
              mappingField,
              `expected ${mappingField} to be a { textureId, slot, uvs } object when present`,
            ),
          )
        } else {
          validateKnownFields(
            mapping,
            ADD_MESH_FACE_MAPPING_FIELDS,
            mappingPath,
            commandIndex,
            issues,
          )
          if (!('textureId' in mapping)) {
            issues.push(
              issue(
                'missing-field',
                `${mappingPath}.textureId`,
                commandIndex,
                `${mappingField}.textureId`,
                `missing ${mappingField}.textureId`,
              ),
            )
          } else {
            validateReferenceId(
              mapping.textureId,
              `${mappingPath}.textureId`,
              commandIndex,
              `${mappingField}.textureId`,
              issues,
            )
          }
          if (!('slot' in mapping)) {
            issues.push(
              issue(
                'missing-field',
                `${mappingPath}.slot`,
                commandIndex,
                `${mappingField}.slot`,
                `missing ${mappingField}.slot`,
              ),
            )
          } else if (
            typeof mapping.slot !== 'number' ||
            !Number.isSafeInteger(mapping.slot) ||
            mapping.slot < 0
          ) {
            issues.push(
              issue(
                'invalid-mesh',
                `${mappingPath}.slot`,
                commandIndex,
                `${mappingField}.slot`,
                `expected ${mappingField}.slot to be a non-negative safe-integer texture slot`,
              ),
            )
          }
          if (!('uvs' in mapping)) {
            issues.push(
              issue(
                'missing-field',
                `${mappingPath}.uvs`,
                commandIndex,
                `${mappingField}.uvs`,
                `missing ${mappingField}.uvs`,
              ),
            )
          } else if (!Array.isArray(mapping.uvs)) {
            issues.push(
              issue(
                'invalid-mesh',
                `${mappingPath}.uvs`,
                commandIndex,
                `${mappingField}.uvs`,
                `expected ${mappingField}.uvs to hold one { u, v } pair per corner`,
              ),
            )
          } else {
            if (Array.isArray(indices) && mapping.uvs.length !== indices.length) {
              issues.push(
                issue(
                  'invalid-mesh',
                  `${mappingPath}.uvs`,
                  commandIndex,
                  `${mappingField}.uvs`,
                  `expected ${indices.length} UV pairs for ${indices.length} corners, received ${mapping.uvs.length}`,
                ),
              )
            }
            for (let c = 0; c < mapping.uvs.length; c += 1) {
              const uv: unknown = mapping.uvs[c]
              const uvPath = `${mappingPath}.uvs[${c}]`
              const uvField = `${mappingField}.uvs[${c}]`
              if (!isRecord(uv)) {
                issues.push(
                  issue(
                    'invalid-mesh',
                    uvPath,
                    commandIndex,
                    uvField,
                    `expected ${uvField} to be a { u, v } object`,
                  ),
                )
                break
              }
              validateKnownFields(uv, ADD_MESH_FACE_UV_FIELDS, uvPath, commandIndex, issues)
              let badUv = false
              for (const axis of ['u', 'v'] as const) {
                if (!isFiniteNumber(uv[axis])) {
                  issues.push(
                    issue(
                      'invalid-mesh',
                      `${uvPath}.${axis}`,
                      commandIndex,
                      `${uvField}.${axis}`,
                      `expected ${uvField}.${axis} to be a finite number`,
                    ),
                  )
                  badUv = true
                  break
                }
              }
              if (badUv) break
            }
          }
        }
      }
      if (issues.length > before) break
    }
  }
}

/** One malformed `FaceSelector` shape problem (never document-aware). */
function faceSelectorIssue(
  path: string,
  commandIndex: number,
  field: string,
  message: string,
): EditDslIssue {
  return issue('invalid-face-selector', path, commandIndex, field, message)
}

function validateFaceIndexRange(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      faceSelectorIssue(path, commandIndex, 'faceIndexRange', 'expected a { start, end? } faceIndexRange object'),
    )
    return
  }
  validateKnownFields(value, FACE_INDEX_RANGE_FIELDS, path, commandIndex, issues)

  const readIndex = (field: 'start' | 'end'): number | null => {
    if (!(field in value)) {
      if (field === 'start') {
        issues.push(
          issue('missing-field', `${path}.start`, commandIndex, 'start', 'missing faceIndexRange.start'),
        )
      }
      return null
    }
    const entry = value[field]
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 0) {
      issues.push(
        faceSelectorIssue(
          `${path}.${field}`,
          commandIndex,
          field,
          `expected faceIndexRange.${field} to be a nonnegative safe integer`,
        ),
      )
      return null
    }
    return entry
  }

  const start = readIndex('start')
  const end = readIndex('end')
  if (start !== null && end !== null && end < start) {
    issues.push(
      faceSelectorIssue(
        `${path}.end`,
        commandIndex,
        'end',
        'expected faceIndexRange.end to be at least faceIndexRange.start',
      ),
    )
  }
}

function validateFaceOrientation(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      faceSelectorIssue(path, commandIndex, 'orientation', 'expected an { axis, sign } orientation object'),
    )
    return
  }
  validateKnownFields(value, FACE_ORIENTATION_FIELDS, path, commandIndex, issues)

  if (!('axis' in value)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing orientation.axis'),
    )
  } else if (!(EDIT_AXIS_VALUES as readonly unknown[]).includes(value.axis)) {
    issues.push(
      faceSelectorIssue(`${path}.axis`, commandIndex, 'axis', 'expected orientation.axis to be x, y or z'),
    )
  }

  if (!('sign' in value)) {
    issues.push(
      issue('missing-field', `${path}.sign`, commandIndex, 'sign', 'missing orientation.sign'),
    )
  } else if (!(FACE_ORIENTATION_SIGN_VALUES as readonly unknown[]).includes(value.sign)) {
    issues.push(
      faceSelectorIssue(
        `${path}.sign`,
        commandIndex,
        'sign',
        'expected orientation.sign to be positive or negative',
      ),
    )
  }
}

function validateFaceSelector(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      faceSelectorIssue(path, commandIndex, 'selector', 'expected a face selector object'),
    )
    return
  }
  validateKnownFields(value, FACE_SELECTOR_FIELDS, path, commandIndex, issues)

  const hasExplicit = 'faceIds' in value
  const scopeFields = FACE_SELECTOR_FIELDS.filter((field) => field !== 'faceIds' && field in value)

  if (hasExplicit) {
    const faceIds = value.faceIds
    if (!Array.isArray(faceIds)) {
      issues.push(
        faceSelectorIssue(`${path}.faceIds`, commandIndex, 'faceIds', 'expected an array of stored face id strings'),
      )
    } else if (faceIds.length === 0) {
      issues.push(
        faceSelectorIssue(
          `${path}.faceIds`,
          commandIndex,
          'faceIds',
          'expected a nonempty faceIds list, or omit faceIds for a scoped selector',
        ),
      )
    } else if (faceIds.length > MAX_FACE_SELECTOR_IDS) {
      issues.push(
        faceSelectorIssue(
          `${path}.faceIds`,
          commandIndex,
          'faceIds',
          `expected at most ${MAX_FACE_SELECTOR_IDS} face ids, received ${faceIds.length}`,
        ),
      )
    } else {
      const seen = new Set<string>()
      faceIds.forEach((faceId, entryIndex) => {
        validateReferenceId(faceId, `${path}.faceIds[${entryIndex}]`, commandIndex, 'faceIds', issues)
        if (typeof faceId === 'string') {
          if (seen.has(faceId)) {
            issues.push(
              faceSelectorIssue(
                `${path}.faceIds[${entryIndex}]`,
                commandIndex,
                'faceIds',
                `duplicate face id "${faceId}"`,
              ),
            )
          }
          seen.add(faceId)
        }
      })
    }
    if (scopeFields.length > 0) {
      issues.push(
        faceSelectorIssue(
          `${path}.faceIds`,
          commandIndex,
          'faceIds',
          'explicit faceIds and scoped selector fields are mutually exclusive',
        ),
      )
    }
    // Still shape-check any scope fields so one pass reports every problem.
  }

  if ('groupId' in value) {
    validateReferenceId(value.groupId, `${path}.groupId`, commandIndex, 'groupId', issues)
  }
  if ('partId' in value) {
    validateReferenceId(value.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }
  if ('groupId' in value && 'partId' in value) {
    issues.push(
      faceSelectorIssue(`${path}.partId`, commandIndex, 'partId', 'groupId and partId scopes are mutually exclusive'),
    )
  }
  if ('includeDescendants' in value) {
    if (typeof value.includeDescendants !== 'boolean') {
      issues.push(
        faceSelectorIssue(
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'expected a boolean includeDescendants value',
        ),
      )
    } else if (!('groupId' in value)) {
      issues.push(
        faceSelectorIssue(
          `${path}.includeDescendants`,
          commandIndex,
          'includeDescendants',
          'includeDescendants requires a groupId scope',
        ),
      )
    }
  }
  if ('faceIndexRange' in value) {
    validateFaceIndexRange(value.faceIndexRange, `${path}.faceIndexRange`, commandIndex, issues)
  }
  if ('orientation' in value) {
    validateFaceOrientation(value.orientation, `${path}.orientation`, commandIndex, issues)
  }
}

function validateRecolorFaces(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, RECOLOR_FACES_FIELDS, path, commandIndex, issues)

  if (!('selector' in command)) {
    issues.push(
      issue('missing-field', `${path}.selector`, commandIndex, 'selector', 'missing selector'),
    )
  } else {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  }

  if (!('color' in command)) {
    issues.push(
      issue('missing-field', `${path}.color`, commandIndex, 'color', 'missing color'),
    )
  } else {
    validateColor(command.color, `${path}.color`, commandIndex, issues)
  }
}

/**
 * Shared `direction` validation for `paint-gradient`/`paint-stripes`:
 * a required strict finite vec3 (invalid-transform), plus a finite,
 * non-zero norm (invalid-gradient-direction).
 */
function validateBulkPaintDirection(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!('direction' in command)) {
    issues.push(
      issue('missing-field', `${path}.direction`, commandIndex, 'direction', 'missing direction'),
    )
    return
  }
  validateStrictVec3(command.direction, `${path}.direction`, commandIndex, 'direction', issues)
  const direction = command.direction
  if (
    isRecord(direction) &&
    isFiniteNumber(direction.x) &&
    isFiniteNumber(direction.y) &&
    isFiniteNumber(direction.z)
  ) {
    const length = Math.hypot(direction.x, direction.y, direction.z)
    if (!Number.isFinite(length) || length === 0) {
      issues.push(
        issue(
          'invalid-gradient-direction',
          `${path}.direction`,
          commandIndex,
          'direction',
          'expected a direction with finite, non-zero norm',
        ),
      )
    }
  }
}

function validateGradientStops(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!Array.isArray(value)) {
    issues.push(
      issue('invalid-gradient-stop', path, commandIndex, 'stops', 'expected an array of { offset, color } stops'),
    )
    return
  }
  if (value.length < MIN_GRADIENT_STOPS || value.length > MAX_GRADIENT_STOPS) {
    issues.push(
      issue(
        'invalid-gradient-stop',
        path,
        commandIndex,
        'stops',
        `expected ${MIN_GRADIENT_STOPS}..${MAX_GRADIENT_STOPS} stops, received ${value.length}`,
      ),
    )
  }

  let previousOffset: number | null = null
  value.forEach((entry, entryIndex) => {
    const entryPath = `${path}[${entryIndex}]`
    if (!isRecord(entry)) {
      issues.push(
        issue('invalid-gradient-stop', entryPath, commandIndex, 'stops', 'expected a { offset, color } stop object'),
      )
      return
    }
    validateKnownFields(entry, GRADIENT_STOP_FIELDS, entryPath, commandIndex, issues)

    if (!('offset' in entry)) {
      issues.push(
        issue('missing-field', `${entryPath}.offset`, commandIndex, 'offset', 'missing stop offset'),
      )
    } else if (
      !isFiniteNumber(entry.offset) ||
      (entry.offset as number) < 0 ||
      (entry.offset as number) > 1
    ) {
      issues.push(
        issue(
          'invalid-gradient-stop',
          `${entryPath}.offset`,
          commandIndex,
          'offset',
          'expected stop offset to be a finite number in the inclusive 0..1 range',
        ),
      )
    } else {
      const offset = entry.offset as number
      if (previousOffset !== null && offset <= previousOffset) {
        issues.push(
          issue(
            'invalid-gradient-stop',
            `${entryPath}.offset`,
            commandIndex,
            'offset',
            'expected stop offsets to be strictly increasing',
          ),
        )
      }
      previousOffset = offset
    }

    if (!('color' in entry)) {
      issues.push(
        issue('missing-field', `${entryPath}.color`, commandIndex, 'color', 'missing stop color'),
      )
    } else {
      validateColor(entry.color, `${entryPath}.color`, commandIndex, issues)
    }
  })
}

function validatePaintGradient(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PAINT_GRADIENT_FIELDS, path, commandIndex, issues)

  if (!('selector' in command)) {
    issues.push(
      issue('missing-field', `${path}.selector`, commandIndex, 'selector', 'missing selector'),
    )
  } else {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  }

  validateBulkPaintDirection(command, path, commandIndex, issues)

  if (!('stops' in command)) {
    issues.push(
      issue('missing-field', `${path}.stops`, commandIndex, 'stops', 'missing stops'),
    )
  } else {
    validateGradientStops(command.stops, `${path}.stops`, commandIndex, issues)
  }
}

function validatePaintStripes(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, PAINT_STRIPES_FIELDS, path, commandIndex, issues)

  if (!('selector' in command)) {
    issues.push(
      issue('missing-field', `${path}.selector`, commandIndex, 'selector', 'missing selector'),
    )
  } else {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  }

  validateBulkPaintDirection(command, path, commandIndex, issues)

  if (!('colors' in command)) {
    issues.push(
      issue('missing-field', `${path}.colors`, commandIndex, 'colors', 'missing colors'),
    )
  } else if (!Array.isArray(command.colors)) {
    issues.push(
      issue('invalid-stripe-palette', `${path}.colors`, commandIndex, 'colors', 'expected an array of RGBA palette colours'),
    )
  } else {
    if (command.colors.length < MIN_STRIPE_COLORS || command.colors.length > MAX_STRIPE_COLORS) {
      issues.push(
        issue(
          'invalid-stripe-palette',
          `${path}.colors`,
          commandIndex,
          'colors',
          `expected ${MIN_STRIPE_COLORS}..${MAX_STRIPE_COLORS} palette colours, received ${command.colors.length}`,
        ),
      )
    }
    command.colors.forEach((color, entryIndex) => {
      validateColor(color, `${path}.colors[${entryIndex}]`, commandIndex, issues, 'colors')
    })
  }

  if (!('period' in command)) {
    issues.push(
      issue('missing-field', `${path}.period`, commandIndex, 'period', 'missing period'),
    )
  } else if (
    !isFiniteNumber(command.period) ||
    (command.period as number) <= 0 ||
    (command.period as number) > 1
  ) {
    issues.push(
      issue(
        'invalid-stripe-period',
        `${path}.period`,
        commandIndex,
        'period',
        'expected period to be a finite number in the (0,1] range',
      ),
    )
  }

  if ('phase' in command) {
    if (
      !isFiniteNumber(command.phase) ||
      (command.phase as number) < 0 ||
      (command.phase as number) >= 1
    ) {
      issues.push(
        issue(
          'invalid-stripe-phase',
          `${path}.phase`,
          commandIndex,
          'phase',
          'expected phase to be a finite number in the [0,1) range',
        ),
      )
    }
  }
}

function validateLinearTripleField(
  value: unknown,
  path: string,
  commandIndex: number,
  field: string,
  issues: EditDslIssue[],
): void {
  if (value === null) return
  if (!Array.isArray(value) || value.length !== 3) {
    issues.push(
      issue(
        'invalid-material-appearance',
        path,
        commandIndex,
        field,
        'expected a [r, g, b] triple or null',
      ),
    )
    return
  }
  value.forEach((channel, index) => {
    if (
      typeof channel !== 'number' ||
      !Number.isFinite(channel) ||
      channel < 0 ||
      channel > 1
    ) {
      issues.push(
        issue(
          'invalid-material-appearance',
          `${path}[${index}]`,
          commandIndex,
          field,
          'expected a finite component in [0, 1]',
        ),
      )
    }
  })
}

function isNonBlackTriple(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.some((channel) => typeof channel === 'number' && channel !== 0)
  )
}

/**
 * Shared appearance-field validation for create/update-material (M5).
 * Shape checks only here; resulting-record unsupported combos that
 * depend on stored state are planner checks. Returns true when any
 * appearance field is present.
 */
function validateMaterialAppearanceFields(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): boolean {
  let present = false
  if ('unlit' in command) {
    present = true
    if (command.unlit !== null && typeof command.unlit !== 'boolean') {
      issues.push(
        issue(
          'invalid-material-appearance',
          `${path}.unlit`,
          commandIndex,
          'unlit',
          'expected a boolean or null',
        ),
      )
    }
  }
  for (const field of ['emissive', 'mapTint'] as const) {
    if (field in command) {
      present = true
      validateLinearTripleField(
        command[field],
        `${path}.${field}`,
        commandIndex,
        field,
        issues,
      )
    }
  }
  if ('alphaMode' in command) {
    present = true
    if (
      command.alphaMode !== null &&
      command.alphaMode !== 'OPAQUE' &&
      command.alphaMode !== 'MASK' &&
      command.alphaMode !== 'BLEND'
    ) {
      issues.push(
        issue(
          'invalid-material-appearance',
          `${path}.alphaMode`,
          commandIndex,
          'alphaMode',
          'expected OPAQUE, MASK, BLEND or null',
        ),
      )
    }
  }
  if ('alphaCutoff' in command) {
    present = true
    if (
      command.alphaCutoff !== null &&
      (typeof command.alphaCutoff !== 'number' ||
        !Number.isFinite(command.alphaCutoff) ||
        command.alphaCutoff < 0)
    ) {
      issues.push(
        issue(
          'invalid-material-appearance',
          `${path}.alphaCutoff`,
          commandIndex,
          'alphaCutoff',
          'expected a finite nonnegative number or null',
        ),
      )
    }
  }
  for (const field of ['metallic', 'roughness'] as const) {
    if (field in command) {
      present = true
      const value = command[field]
      if (
        value !== null &&
        (typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value < 0 ||
          value > 1)
      ) {
        issues.push(
          issue(
            'invalid-material-appearance',
            `${path}.${field}`,
            commandIndex,
            field,
            'expected a finite number in [0, 1] or null',
          ),
        )
      }
    }
  }
  if ('emissiveStrength' in command) {
    present = true
    const value = command.emissiveStrength
    if (
      value !== null &&
      (typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 32)
    ) {
      issues.push(
        issue(
          'invalid-material-appearance',
          `${path}.emissiveStrength`,
          commandIndex,
          'emissiveStrength',
          'expected a finite number in [0, 32] or null',
        ),
      )
    }
  }
  if ('doubleSided' in command) {
    present = true
    if (command.doubleSided !== null && typeof command.doubleSided !== 'boolean') {
      issues.push(
        issue(
          'invalid-material-appearance',
          `${path}.doubleSided`,
          commandIndex,
          'doubleSided',
          'expected a boolean doubleSided or null',
        ),
      )
    }
  }
  return present
}

function validateCreateMaterial(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, CREATE_MATERIAL_FIELDS, path, commandIndex, issues)

  if (!('materialId' in command)) {
    issues.push(
      issue(
        'missing-field',
        `${path}.materialId`,
        commandIndex,
        'materialId',
        'missing materialId',
      ),
    )
  } else {
    validateStableId(
      command.materialId,
      `${path}.materialId`,
      commandIndex,
      'materialId',
      issues,
    )
  }

  if (!('name' in command)) {
    issues.push(
      issue('missing-field', `${path}.name`, commandIndex, 'name', 'missing name'),
    )
  } else {
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }

  if (!('color' in command)) {
    issues.push(
      issue('missing-field', `${path}.color`, commandIndex, 'color', 'missing color'),
    )
  } else {
    validateColor(command.color, `${path}.color`, commandIndex, issues)
  }

  validateMaterialAppearanceFields(command, path, commandIndex, issues)
  if (
    command.unlit === true &&
    'emissive' in command &&
    command.emissive !== null &&
    isNonBlackTriple(command.emissive)
  ) {
    issues.push(
      issue(
        'invalid-material-appearance',
        `${path}.emissive`,
        commandIndex,
        'emissive',
        'unlit materials cannot carry emissive',
      ),
    )
  }
  if (
    command.unlit === true &&
    'emissiveStrength' in command &&
    typeof command.emissiveStrength === 'number' &&
    command.emissiveStrength !== 0
  ) {
    issues.push(
      issue(
        'invalid-material-appearance',
        `${path}.emissiveStrength`,
        commandIndex,
        'emissiveStrength',
        'unlit materials cannot carry emission strength',
      ),
    )
  }
  if (
    'alphaCutoff' in command &&
    command.alphaCutoff !== null &&
    command.alphaMode !== 'MASK'
  ) {
    issues.push(
      issue(
        'invalid-material-appearance',
        `${path}.alphaCutoff`,
        commandIndex,
        'alphaCutoff',
        'alphaCutoff requires alphaMode MASK',
      ),
    )
  }
}

function validateUpdateMaterial(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, UPDATE_MATERIAL_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'materialId', issues)

  let hasField = false
  if ('name' in command) {
    hasField = true
    validateName(command.name, `${path}.name`, commandIndex, issues)
  }
  if ('color' in command) {
    hasField = true
    validateColor(command.color, `${path}.color`, commandIndex, issues)
  }
  if (validateMaterialAppearanceFields(command, path, commandIndex, issues)) {
    hasField = true
  }
  // Same-command combos determinable without stored state.
  if (
    command.unlit === true &&
    'emissive' in command &&
    command.emissive !== null &&
    isNonBlackTriple(command.emissive)
  ) {
    issues.push(
      issue(
        'invalid-material-appearance',
        `${path}.emissive`,
        commandIndex,
        'emissive',
        'unlit materials cannot carry emissive',
      ),
    )
  }
  if (
    command.unlit === true &&
    'emissiveStrength' in command &&
    typeof command.emissiveStrength === 'number' &&
    command.emissiveStrength !== 0
  ) {
    issues.push(
      issue(
        'invalid-material-appearance',
        `${path}.emissiveStrength`,
        commandIndex,
        'emissiveStrength',
        'unlit materials cannot carry emission strength',
      ),
    )
  }
  if (
    'alphaCutoff' in command &&
    command.alphaCutoff !== null &&
    'alphaMode' in command &&
    command.alphaMode !== 'MASK'
  ) {
    issues.push(
      issue(
        'invalid-material-appearance',
        `${path}.alphaCutoff`,
        commandIndex,
        'alphaCutoff',
        'alphaCutoff requires alphaMode MASK',
      ),
    )
  }
  if (!hasField) {
    issues.push(
      issue(
        'invalid-material-update',
        `${path}.type`,
        commandIndex,
        'type',
        'expected at least one of name, color or appearance fields',
      ),
    )
  }
}

function validateDeleteMaterial(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DELETE_MATERIAL_FIELDS, path, commandIndex, issues)

  validateRequiredReferenceId(command, path, commandIndex, 'materialId', issues)
}

function validateAssignMaterial(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, ASSIGN_MATERIAL_FIELDS, path, commandIndex, issues)

  if (!('selector' in command)) {
    issues.push(
      issue('missing-field', `${path}.selector`, commandIndex, 'selector', 'missing selector'),
    )
  } else {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  }

  validateRequiredReferenceId(command, path, commandIndex, 'materialId', issues)
}

function validateDetachMaterial(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, DETACH_MATERIAL_FIELDS, path, commandIndex, issues)

  if (!('selector' in command)) {
    issues.push(
      issue('missing-field', `${path}.selector`, commandIndex, 'selector', 'missing selector'),
    )
  } else {
    validateFaceSelector(command.selector, `${path}.selector`, commandIndex, issues)
  }
}

function validateCommand(
  value: unknown,
  index: number,
  issues: EditDslIssue[],
  commandPath = `commands[${index}]`,
): void {
  const path = commandPath

  if (!isRecord(value)) {
    issues.push(
      issue('invalid-command', path, index, '$', 'expected a command object'),
    )
    return
  }

  if (!('type' in value)) {
    issues.push(
      issue('missing-field', `${path}.type`, index, 'type', 'missing command type'),
    )
    return
  }

  if (typeof value.type !== 'string') {
    issues.push(
      issue('invalid-command', `${path}.type`, index, 'type', 'expected a command type string'),
    )
    return
  }

  switch (value.type) {
    case 'add-part':
      validateAddPart(value, path, index, issues)
      return
    case 'transform-part':
      validateTransformPart(value, path, index, issues)
      return
    case 'create-group':
      validateCreateGroup(value, path, index, issues)
      return
    case 'reparent-node':
      validateReparentNode(value, path, index, issues)
      return
    case 'transform-group':
      validateTransformGroup(value, path, index, issues)
      return
    case 'set-world-transform':
      validateSetWorldTransform(value, path, index, issues)
      return
    case 'rotate-group':
      validateRotateGroup(value, path, index, issues)
      return
    case 'rotate-node':
      validateRotateNode(value, path, index, issues)
      return
    case 'align-axis':
      validateAlignAxis(value, path, index, issues)
      return
    case 'look-at':
      validateLookAt(value, path, index, issues)
      return
    case 'offset-along-axis':
      validateOffsetAlongAxis(value, path, index, issues)
      return
    case 'fit-between':
      validateFitBetween(value, path, index, issues)
      return
    case 'attach-to-node':
      validateAttachToNode(value, path, index, issues)
      return
    case 'place-on-face':
      validatePlaceOnFace(value, path, index, issues)
      return
    case 'distribute-along-axis':
      validateDistributeAlongAxis(value, path, index, issues)
      return
    case 'rotate-around-point':
      validateRotateAroundPoint(value, path, index, issues)
      return
    case 'resize-part':
      validateResizePart(value, path, index, issues)
      return
    case 'set-part':
      validateSetPart(value, path, index, issues)
      return
    case 'bulk-edit-parts':
      validateBulkEditParts(value, path, index, issues)
      return
    case 'set-metadata':
      validateSetMetadata(value, path, index, issues)
      return
    case 'set-asset-profile':
      validateSetAssetProfile(value, path, index, issues)
      return
    case 'create-socket':
      validateCreateSocket(value, path, index, issues)
      return
    case 'snap-sockets':
      validateSnapSockets(value, path, index, issues)
      return
    case 'save-camera':
      validateSaveCamera(value, path, index, issues)
      return
    case 'set-camera-key':
      validateSetCameraKey(value, path, index, issues)
      return
    case 'replace-camera-keys':
      validateReplaceCameraKeys(value, path, index, issues)
      return
    case 'move-camera-key':
      validateMoveCameraKey(value, path, index, issues)
      return
    case 'delete-camera-key':
      validateDeleteCameraKey(value, path, index, issues)
      return
    case 'bind-camera':
      validateBindCamera(value, path, index, issues)
      return
    case 'detach-camera':
      validateDetachCamera(value, path, index, issues)
      return
    case 'set-presentation':
      validateSetPresentation(value, path, index, issues)
      return
    case 'set-pivot':
      validateSetPivot(value, path, index, issues)
      return
    case 'delete-part':
      validateDeletePart(value, path, index, issues)
      return
    case 'delete-group':
      validateDeleteGroup(value, path, index, issues)
      return
    case 'update-annular-recipe':
      validateUpdateAnnularRecipe(value, path, index, issues)
      return
    case 'update-longitudinal-loft':
      validateUpdateLongitudinalLoft(value, path, index, issues)
      return
    case 'bake-recipe':
      validateBakeRecipe(value, path, index, issues)
      return
    case 'update-radial-assembly':
      validateUpdateRadialAssembly(value, path, index, issues)
      return
    case 'duplicate-part':
      validateDuplicatePart(value, path, index, issues)
      return
    case 'fill-face':
      validateFillFace(value, path, index, issues)
      return
    case 'create-clip':
      validateCreateClip(value, path, index, issues)
      return
    case 'update-clip':
      validateUpdateClip(value, path, index, issues)
      return
    case 'delete-clip':
      validateDeleteClip(value, path, index, issues)
      return
    case 'set-key':
      validateSetKey(value, path, index, issues)
      return
    case 'move-key':
      validateMoveKey(value, path, index, issues)
      return
    case 'delete-key':
      validateDeleteKey(value, path, index, issues)
      return
    case 'animate-rotation':
      validateAnimateRotation(value, path, index, issues)
      return
    case 'animate-orbit':
      validateAnimateOrbit(value, path, index, issues)
      return
    case 'animate-oscillate':
      validateAnimateOscillate(value, path, index, issues)
      return
    case 'animate-pulse':
      validateAnimatePulse(value, path, index, issues)
      return
    case 'simplify-parts':
      validateSimplifyParts(value, path, index, issues)
      return
    case 'pack-parts':
      validatePackParts(value, path, index, issues)
      return
    case 'set-primitive-segments':
      validateSetPrimitiveSegments(value, path, index, issues)
      return
    case 'randomize-vertices':
      validateRandomizeVertices(value, path, index, issues)
      return
    case 'taper-part':
      validateTaperPart(value, path, index, issues)
      return
    case 'bend-part':
      validateBendPart(value, path, index, issues)
      break
    case 'twist-part':
      validateTwistPart(value, path, index, issues)
      return
    case 'shear-part':
      validateShearPart(value, path, index, issues)
      return
    case 'smooth-part':
      validateSmoothPart(value, path, index, issues)
      return
    case 'displace-part':
      validateDisplacePart(value, path, index, issues)
      return
    case 'subdivide-part':
      validateSubdividePart(value, path, index, issues)
      return
    case 'shell-part':
      validateShellPart(value, path, index, issues)
      return
    case 'conform-part':
      validateConformPart(value, path, index, issues)
      return
    case 'bridge-loops':
      validateBridgeLoopsCommand(value, path, index, issues)
      return
    case 'connect-points':
      validateConnectPoints(value, path, index, issues)
      return
    case 'distribute-details':
      validateDistributeDetails(value, path, index, issues)
      return
    case 'detail-preset':
      validateDetailPreset(value, path, index, issues)
      return
    case 'move-vertices':
      validateMoveVertices(value, path, index, issues)
      return
    case 'pull-face':
      validatePullFace(value, path, index, issues)
      return
    case 'inset-face':
      validateInsetFace(value, path, index, issues)
      return
    case 'align-parts':
      validateAlignParts(value, path, index, issues)
      return
    case 'set-dimensions':
      validateSetDimensions(value, path, index, issues)
      return
    case 'loft-profile':
      validateLoftProfile(value, path, index, issues)
      return
    case 'add-mesh':
      validateAddMesh(value, path, index, issues)
      return
    case 'create-paint-sheet':
      validateCreatePaintSheet(value, path, index, issues)
      return
    case 'allocate-face-region':
      validateAllocateFaceRegion(value, path, index, issues)
      return
    case 'project-uv':
      validateProjectUv(value, path, index, issues)
      return
    case 'transform-uv':
      validateTransformUv(value, path, index, issues)
      return
    case 'set-sheet-layout':
      validateSetSheetLayout(value, path, index, issues)
      return
    case 'make-face-paintable':
      validateMakeFacePaintable(value, path, index, issues)
      return
    case 'draw-face-shape':
      validateDrawFaceShape(value, path, index, issues)
      return
    case 'draw-face-shapes':
      validateDrawFaceShapes(value, path, index, issues)
      return
    case 'generate-height-from-paint':
      validateGenerateHeightFromPaint(value, path, index, issues)
      return
    case 'draw-height-shape':
      validateDrawHeightShape(value, path, index, issues)
      return
    case 'set-relief-strength':
      validateSetReliefStrength(value, path, index, issues)
      return
    case 'set-relief-enabled':
      validateSetReliefEnabled(value, path, index, issues)
      return
    case 'remove-relief':
      validateRemoveRelief(value, path, index, issues)
      return
    case 'paint-pattern':
      validatePaintPattern(value, path, index, issues)
      return
    case 'industrial-panels':
      validateIndustrialPanels(value, path, index, issues)
      return
    case 'set-group-pivot':
      validateSetGroupPivot(value, path, index, issues)
      return
    case 'capture-shared-rig':
      validateCaptureSharedRig(value, path, index, issues)
      return
    case 'clear-shared-rig':
      validateClearSharedRig(value, path, index, issues)
      return
    case 'bind-skin': validateBindSkin(value, path, index, issues); return
    case 'set-skin-weights': validateSetSkinWeights(value, path, index, issues); return
    case 'bind-procedural-chain': validateBindProceduralChain(value, path, index, issues); return
    case 'transfer-weights': validateTransferWeights(value, path, index, issues); return
    case 'replace-component': validateReplaceComponent(value, path, index, issues); return
    case 'exchange-weighted-module': validateExchangeWeightedModule(value, path, index, issues); return
    case 'close-loop':
      validateCloseLoop(value, path, index, issues)
      return
    case 'repeat-node-tracks':
      validateRepeatNodeTracks(value, path, index, issues)
      return
    case 'set-edge-length':
      validateSetEdgeLength(value, path, index, issues)
      return
    case 'set-face-shading':
      validateSetFaceShading(value, path, index, issues)
      return
    case 'cut-face':
      validateCutFace(value, path, index, issues)
      return
    case 'bevel-edge':
      validateBevelEdge(value, path, index, issues)
      return
    case 'transform-parts':
      validateTransformParts(value, path, index, issues)
      return
    case 'group-parts':
      validateGroupParts(value, path, index, issues)
      return
    case 'weld-parts':
      validateWeldParts(value, path, index, issues)
      return
    case 'linear-array':
      validateLinearArray(value, path, index, issues)
      return
    case 'radial-array':
      validateRadialArray(value, path, index, issues)
      return
    case 'radial-group-array':
      validateRadialGroupArray(value, path, index, issues)
      return
    case 'mirror-group':
      validateMirrorGroup(value, path, index, issues)
      return
    case 'duplicate-group':
      validateDuplicateGroup(value, path, index, issues)
      return
    case 'instance-group':
      validateInstanceGroup(value, path, index, issues)
      return
    case 'make-unique':
      validateMakeUnique(value, path, index, issues)
      return
    case 'refresh-instances':
      validateRefreshInstances(value, path, index, issues)
      return
    case 'set-instance-material-override':
      validateSetInstanceMaterialOverride(value, path, index, issues)
      return
    case 'set-instance-paint-override':
      validateSetInstancePaintOverride(value, path, index, issues)
      return
    case 'clear-instance-paint-override':
      validateClearInstancePaintOverride(value, path, index, issues)
      return
    case 'scatter-parts':
      validateScatterParts(value, path, index, issues)
      return
    case 'create-arc':
      validateCreateArc(value, path, index, issues)
      return
    case 'create-shape':
      validateCreateShape(value, path, index, issues)
      return
    case 'create-surface':
      validateCreateSurface(value, path, index, issues)
      return
    case 'create-paired-control-surfaces':
      validateCreatePairedControlSurfaces(value, path, index, issues)
      return
    case 'lathe-profile':
      validateLatheProfile(value, path, index, issues)
      return
    case 'wrap-around':
      validateWrapAround(value, path, index, issues)
      return
    case 'panelize-quad':
      validatePanelizeQuad(value, path, index, issues)
      return
    case 'extrude-profile':
      validateExtrudeProfile(value, path, index, issues)
      return
    case 'sweep-profile':
      validateSweepProfile(value, path, index, issues)
      return
    case 'recolor-faces':
      validateRecolorFaces(value, path, index, issues)
      return
    case 'remap-solid-palette':
      validateKnownFields(value, REMAP_SOLID_PALETTE_FIELDS, path, index, issues)
      if (!('selector' in value)) issues.push(issue('missing-field', `${path}.selector`, index, 'selector', 'missing selector'))
      else {
        validateFaceSelector(value.selector, `${path}.selector`, index, issues)
        if (!isRecord(value.selector) || typeof value.selector.partId !== 'string' || Object.keys(value.selector).some(field => !['partId', 'faceIndexRange'].includes(field))) issues.push(issue('invalid-selector', `${path}.selector`, index, 'selector', 'remap requires one partId selector with optional faceIndexRange'))
      }
      if (!Array.isArray(value.mappings) || value.mappings.length < 1 || value.mappings.length > 64) issues.push(issue('invalid-palette-mappings', `${path}.mappings`, index, 'mappings', 'expected 1-64 mappings'))
      else {
        const seen = new Set<string>()
        value.mappings.forEach((mapping: unknown, mappingIndex: number) => {
          if (!isRecord(mapping)) { issues.push(issue('invalid-palette-mapping', `${path}.mappings[${mappingIndex}]`, index, 'mappings', 'expected {from,to}')); return }
          validateKnownFields(mapping, ['from', 'to'], `${path}.mappings[${mappingIndex}]`, index, issues)
          for (const key of ['from', 'to'] as const) {
            if (!(key in mapping)) issues.push(issue('missing-field', `${path}.mappings[${mappingIndex}].${key}`, index, key, `missing ${key}`))
            else {
              validateColor(mapping[key], `${path}.mappings[${mappingIndex}].${key}`, index, issues)
              if (Array.isArray(mapping[key]) && mapping[key][3] !== 255) issues.push(issue('invalid-palette-alpha', `${path}.mappings[${mappingIndex}].${key}`, index, key, 'palette colors must be opaque'))
            }
          }
          if (Array.isArray(mapping.from)) { const source = mapping.from.join(','); if (seen.has(source)) issues.push(issue('duplicate-palette-source', `${path}.mappings[${mappingIndex}].from`, index, 'from', 'duplicate source color')); seen.add(source) }
        })
      }
      return
    case 'paint-gradient':
      validatePaintGradient(value, path, index, issues)
      return
    case 'paint-stripes':
      validatePaintStripes(value, path, index, issues)
      return
    case 'create-material':
      validateCreateMaterial(value, path, index, issues)
      return
    case 'update-material':
      validateUpdateMaterial(value, path, index, issues)
      return
    case 'delete-material':
      validateDeleteMaterial(value, path, index, issues)
      return
    case 'assign-material':
      validateAssignMaterial(value, path, index, issues)
      return
    case 'detach-material':
      validateDetachMaterial(value, path, index, issues)
      return
    default:
      issues.push(
        issue(
          'unknown-command',
          `${path}.type`,
          index,
          'type',
          `unknown command type "${value.type}"`,
          commandRepairForType(value.type),
        ),
      )
  }
}

/**
 * Validate a candidate batch and return every schema problem. An empty array
 * means the value is an `EditBatchRequest`. Envelope issues use
 * `commandIndex: null`; command issues identify both index and field.
 *
 * Oversized batches are rejected before their commands are examined, keeping
 * validation bounded for untrusted input.
 */
export function validateEditBatch(value: unknown): EditDslIssue[] {
  const issues: EditDslIssue[] = []

  if (!isRecord(value)) {
    issues.push(
      issue('invalid-envelope', '$', null, '$', 'expected an edit batch object'),
    )
    return issues
  }

  validateEditBatchHeader(value, BATCH_FIELDS, issues)

  if (
    'previewDigest' in value
    && (typeof value.previewDigest !== 'string'
      || !/^[0-9a-f]{64}$/.test(value.previewDigest))
  ) {
    issues.push(
      issue(
        'invalid-digest',
        'previewDigest',
        null,
        'previewDigest',
        'expected a lowercase hex SHA-256 preview digest',
      ),
    )
  }

  if (!('commands' in value)) {
    issues.push(
      issue('missing-field', 'commands', null, 'commands', 'missing commands'),
    )
    return issues
  }

  if (!Array.isArray(value.commands)) {
    issues.push(
      issue('invalid-envelope', 'commands', null, 'commands', 'expected a commands array'),
    )
    return issues
  }

  if (value.commands.length === 0) {
    issues.push(
      issue('empty-batch', 'commands', null, 'commands', 'expected at least one command'),
    )
    return issues
  }

  if (value.commands.length > MAX_BATCH_COMMANDS) {
    issues.push(
      issue(
        'batch-too-large',
        'commands',
        null,
        'commands',
        `expected at most ${MAX_BATCH_COMMANDS} commands, received ${value.commands.length}`,
      ),
    )
    return issues
  }

  value.commands.forEach((command, index) => {
    validateCommand(command, index, issues)
  })
  validateDisjointPaletteRanges(value.commands.map((command, index) => ({ command, index, path: `commands[${index}]` })), issues)

  return issues
}

function validateDisjointPaletteRanges(commands: Array<{ command: unknown; path: string; index: number }>, issues: EditDslIssue[]): void {
  const claimed: Array<{ partId: string; start: number; end: number; path: string }> = []
  commands.forEach(({ command: raw, path, index }) => {
    if (!isRecord(raw) || raw.type !== 'remap-solid-palette' || !isRecord(raw.selector) || typeof raw.selector.partId !== 'string') return
    const partId = raw.selector.partId
    const range = isRecord(raw.selector.faceIndexRange) ? raw.selector.faceIndexRange : null
    const start = range !== null && Number.isSafeInteger(range.start) ? range.start as number : 0
    const end = range !== null && Number.isSafeInteger(range.end) ? range.end as number : Number.MAX_SAFE_INTEGER
    const overlap = claimed.find((prior) => prior.partId === partId && start <= prior.end && prior.start <= end)
    if (overlap !== undefined) issues.push(issue('overlapping-palette-ranges', `${path}.selector`, index, 'selector', `palette selector overlaps ${overlap.path}`))
    else claimed.push({ partId, start, end, path })
  })
}

/**
 * Validate the version, revision, label and compact-result fields shared by
 * both apply envelopes. Command or chunk shape is validated by the caller.
 */
function validateEditBatchHeader(
  value: Record<string, unknown>,
  fields: readonly string[],
  issues: EditDslIssue[],
): void {
  validateKnownFields(value, fields, '$', null, issues)

  if (!('dslVersion' in value)) {
    issues.push(
      issue('missing-field', 'dslVersion', null, 'dslVersion', 'missing dslVersion'),
    )
  } else if (value.dslVersion !== EDIT_DSL_VERSION) {
    issues.push(
      issue(
        'unsupported-version',
        'dslVersion',
        null,
        'dslVersion',
        `unsupported dslVersion ${JSON.stringify(value.dslVersion)}, expected ${EDIT_DSL_VERSION}`,
      ),
    )
  }

  if (!('baseRevision' in value)) {
    issues.push(
      issue('missing-field', 'baseRevision', null, 'baseRevision', 'missing baseRevision'),
    )
  } else if (!isRevision(value.baseRevision)) {
    issues.push(
      issue(
        'invalid-revision',
        'baseRevision',
        null,
        'baseRevision',
        'expected a non-negative safe integer revision',
      ),
    )
  }

  if ('label' in value) {
    if (
      typeof value.label !== 'string' ||
      value.label.trim().length === 0
    ) {
      issues.push(
        issue('invalid-label', 'label', null, 'label', 'expected a non-empty string label'),
      )
    } else if (value.label.length > MAX_BATCH_LABEL_LENGTH) {
      issues.push(
        issue(
          'invalid-label',
          'label',
          null,
          'label',
          `expected a label of at most ${MAX_BATCH_LABEL_LENGTH} characters`,
        ),
      )
    }
  }

  if (
    'includeCompactResult' in value &&
    typeof value.includeCompactResult !== 'boolean'
  ) {
    issues.push(
      issue(
        'invalid-compact-result',
        'includeCompactResult',
        null,
        'includeCompactResult',
        'expected a boolean includeCompactResult opt-in',
      ),
    )
  }
}

/**
 * Validate a bounded transaction envelope: one revision pin and 1 to
 * MAX_BATCH_CHUNKS ordered chunks of 1 to MAX_BATCH_COMMANDS commands.
 * Chunk command issues use `chunks[i].commands[j]` paths with the global
 * command index (chunk 0 commands first), so an apply and a preflight report
 * the same address for the same command.
 */
export function validateEditBatchTransaction(value: unknown): EditDslIssue[] {
  const issues: EditDslIssue[] = []

  if (!isRecord(value)) {
    issues.push(
      issue('invalid-envelope', '$', null, '$', 'expected an edit transaction object'),
    )
    return issues
  }

  validateEditBatchHeader(value, TRANSACTION_BATCH_FIELDS, issues)

  if (!('chunks' in value)) {
    issues.push(
      issue('missing-field', 'chunks', null, 'chunks', 'missing chunks'),
    )
    return issues
  }

  if (!Array.isArray(value.chunks)) {
    issues.push(
      issue('invalid-envelope', 'chunks', null, 'chunks', 'expected a chunks array'),
    )
    return issues
  }

  if (value.chunks.length === 0) {
    issues.push(
      issue('empty-batch', 'chunks', null, 'chunks', 'expected at least one chunk'),
    )
    return issues
  }

  if (value.chunks.length > MAX_BATCH_CHUNKS) {
    issues.push(
      issue(
        'batch-too-large',
        'chunks',
        null,
        'chunks',
        `expected at most ${MAX_BATCH_CHUNKS} chunks, received ${value.chunks.length}`,
      ),
    )
    return issues
  }

  let commandOffset = 0
  const paletteCommands: Array<{ command: unknown; path: string; index: number }> = []
  value.chunks.forEach((chunkValue, chunkIndex) => {
    const chunkPath = `chunks[${chunkIndex}]`
    if (!isRecord(chunkValue)) {
      issues.push(
        issue('invalid-envelope', chunkPath, null, 'chunks', 'expected a chunk object'),
      )
      return
    }
    validateKnownFields(chunkValue, CHUNK_FIELDS, chunkPath, null, issues)
    const chunkCommands = Array.isArray(chunkValue.commands)
      ? chunkValue.commands
      : null
    const chunkOffset = commandOffset
    if (chunkCommands !== null) {
      commandOffset = chunkOffset + chunkCommands.length
    }
    if (!('commands' in chunkValue)) {
      issues.push(
        issue(
          'missing-field',
          `${chunkPath}.commands`,
          null,
          'commands',
          'missing chunk commands',
        ),
      )
      return
    }
    if (chunkCommands === null) {
      issues.push(
        issue(
          'invalid-envelope',
          `${chunkPath}.commands`,
          null,
          'commands',
          'expected a commands array',
        ),
      )
      return
    }
    if (chunkCommands.length === 0) {
      issues.push(
        issue(
          'empty-batch',
          `${chunkPath}.commands`,
          null,
          'commands',
          'expected at least one command',
        ),
      )
      return
    }
    if (chunkCommands.length > MAX_BATCH_COMMANDS) {
      issues.push(
        issue(
          'batch-too-large',
          `${chunkPath}.commands`,
          null,
          'commands',
          `expected at most ${MAX_BATCH_COMMANDS} commands, received ${chunkCommands.length}`,
        ),
      )
      return
    }
    chunkCommands.forEach((command, localIndex) => {
      paletteCommands.push({ command, path: `${chunkPath}.commands[${localIndex}]`, index: chunkOffset + localIndex })
      validateCommand(
        command,
        chunkOffset + localIndex,
        issues,
        `${chunkPath}.commands[${localIndex}]`,
      )
    })
  })

  validateDisjointPaletteRanges(paletteCommands, issues)

  return issues
}

/** True when the raw apply value carries a `chunks` field (any shape). */
export function isEditBatchTransactionEnvelope(
  value: unknown,
): value is Record<string, unknown> {
  return isRecord(value) && 'chunks' in value
}

/**
 * Validate an unknown value and return it as an `EditBatchRequest`. Throws an
 * `EditBatchValidationError` carrying every structured issue when invalid.
 */
export function parseEditBatch(value: unknown): EditBatchRequest {
  const issues = validateEditBatch(value)
  if (issues.length > 0) {
    throw new EditBatchValidationError(issues)
  }

  return value as EditBatchRequest
}

function inspectionQueryIssue(
  path: string,
  field: string,
  message: string,
  repair?: Pick<
    InspectionQueryIssue,
    'guidance' | 'allowedValues' | 'example' | 'reference'
  >,
): InspectionQueryIssue {
  return {
    code: 'invalid-arguments',
    path,
    field,
    message,
    ...(repair ?? {}),
  }
}

function validateInspectionCursor(
  value: unknown,
  path: string,
  issues: InspectionQueryIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(
      inspectionQueryIssue(
        path,
        'cursor',
        'expected a { revision, offset } cursor object',
      ),
    )
    return
  }

  for (const field of Object.keys(value)) {
    if (!['revision', 'offset', 'token'].includes(field)) {
      issues.push(
        inspectionQueryIssue(
          `${path}.${field}`,
          field,
          `unknown cursor field "${field}"`,
        ),
      )
    }
  }

  if (!('revision' in value) || !isRevision(value.revision)) {
    issues.push(
      inspectionQueryIssue(
        `${path}.revision`,
        'cursor',
        'expected a nonnegative safe integer revision',
      ),
    )
  }

  if (
    !('offset' in value) ||
    typeof value.offset !== 'number' ||
    !Number.isSafeInteger(value.offset) ||
    value.offset <= 0
  ) {
    issues.push(
      inspectionQueryIssue(
        `${path}.offset`,
        'cursor',
        'expected a positive safe integer offset',
      ),
    )
  }

  if ('token' in value) {
    if (
      typeof value.token !== 'string' ||
      value.token.trim().length === 0 ||
      value.token.length > 256
    ) {
      issues.push(
        inspectionQueryIssue(
          `${path}.token`,
          'cursor',
          'expected a nonblank token string of at most 256 characters',
        ),
      )
    }
  }
}

/**
 * Validate the batched-preview options shared by simplify-preview and
 * primitive-segments-preview: `batched` is boolean, a batched continuation
 * cursor requires an opaque `token`, and ordinary cursors reject one.
 */
function validatePreviewBatchQuery(
  value: Record<string, unknown>,
  issues: InspectionQueryIssue[],
): void {
  if ('batched' in value && typeof value.batched !== 'boolean') {
    issues.push(
      inspectionQueryIssue('batched', 'batched', 'expected a boolean'),
    )
  }
  const batched = value.batched === true
  if ('cursor' in value && isRecord(value.cursor)) {
    if (batched && !('token' in value.cursor)) {
      issues.push(
        inspectionQueryIssue(
          'cursor.token',
          'cursor',
          'batched continuation requires a cursor token',
        ),
      )
    } else if (!batched && 'token' in value.cursor) {
      issues.push(
        inspectionQueryIssue(
          'cursor.token',
          'cursor',
          'cursor token is valid only with batched: true',
        ),
      )
    }
  }
}

function validateInspectionReference(
  value: unknown,
  path: string,
  field: string,
  issues: InspectionQueryIssue[],
): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    issues.push(
      inspectionQueryIssue(path, field, 'expected a nonblank stored id string'),
    )
  }
}

/** Validate the nested scope of a `bulk-edit-preview` query (aff.4). */
function validateInspectionBulkPartScope(
  scope: unknown,
  path: string,
  issues: InspectionQueryIssue[],
): void {
  if (!isRecord(scope)) {
    issues.push(
      inspectionQueryIssue(path, 'scope', 'expected a part scope object'),
    )
    return
  }
  for (const field of Object.keys(scope)) {
    if (!(BULK_PART_SCOPE_FIELDS as readonly string[]).includes(field)) {
      issues.push(
        inspectionQueryIssue(
          `${path}.${field}`,
          'scope',
          `unknown scope field "${field}"`,
        ),
      )
    }
  }
  const hasPartIds = 'partIds' in scope
  const hasGroupId = 'groupId' in scope
  if (hasPartIds === hasGroupId) {
    issues.push(
      inspectionQueryIssue(
        path,
        'scope',
        hasPartIds
          ? 'partIds and groupId scopes are mutually exclusive'
          : 'expected exactly one of partIds or groupId',
      ),
    )
  }
  if (hasPartIds) {
    if (!Array.isArray(scope.partIds)) {
      issues.push(
        inspectionQueryIssue(
          `${path}.partIds`,
          'partIds',
          'expected an array of part ids',
        ),
      )
    } else {
      if (scope.partIds.length < 1 || scope.partIds.length > MAX_BULK_EDIT_PARTS) {
        issues.push(
          inspectionQueryIssue(
            `${path}.partIds`,
            'partIds',
            `expected 1-${MAX_BULK_EDIT_PARTS} part ids`,
          ),
        )
      }
      const seen = new Set<string>()
      scope.partIds.forEach((partId, memberIndex) => {
        validateInspectionReference(
          partId,
          `${path}.partIds[${memberIndex}]`,
          'partIds',
          issues,
        )
        if (typeof partId === 'string') {
          if (seen.has(partId)) {
            issues.push(
              inspectionQueryIssue(
                `${path}.partIds[${memberIndex}]`,
                'partIds',
                `duplicate part id "${partId}"`,
              ),
            )
          }
          seen.add(partId)
        }
      })
    }
  }
  if (hasGroupId) {
    validateInspectionReference(scope.groupId, `${path}.groupId`, 'groupId', issues)
  }
  if ('includeDescendants' in scope) {
    if (typeof scope.includeDescendants !== 'boolean') {
      issues.push(
        inspectionQueryIssue(
          `${path}.includeDescendants`,
          'includeDescendants',
          'expected a boolean includeDescendants value',
        ),
      )
    } else if (!hasGroupId) {
      issues.push(
        inspectionQueryIssue(
          `${path}.includeDescendants`,
          'includeDescendants',
          'includeDescendants requires a groupId scope',
        ),
      )
    }
  }
  if ('nameFilter' in scope) {
    const filter = scope.nameFilter
    const filterPath = `${path}.nameFilter`
    if (!isRecord(filter)) {
      issues.push(
        inspectionQueryIssue(
          filterPath,
          'nameFilter',
          'expected a name filter object',
        ),
      )
      return
    }
    for (const field of Object.keys(filter)) {
      if (field !== 'kind' && field !== 'value') {
        issues.push(
          inspectionQueryIssue(
            `${filterPath}.${field}`,
            'nameFilter',
            `unknown name filter field "${field}"`,
          ),
        )
      }
    }
    if (
      !('kind' in filter) ||
      typeof filter.kind !== 'string' ||
      !(BULK_NAME_FILTER_KINDS as readonly string[]).includes(filter.kind)
    ) {
      issues.push(
        inspectionQueryIssue(
          `${filterPath}.kind`,
          'nameFilter',
          `expected a name filter kind of ${BULK_NAME_FILTER_KINDS.join(', ')}`,
        ),
      )
    }
    if (
      !('value' in filter) ||
      typeof filter.value !== 'string' ||
      filter.value.trim().length === 0 ||
      codePointLength(filter.value) > MAX_CLIP_NAME_LENGTH
    ) {
      issues.push(
        inspectionQueryIssue(
          `${filterPath}.value`,
          'nameFilter',
          `expected a nonblank name filter value of at most ${MAX_CLIP_NAME_LENGTH} Unicode code points`,
        ),
      )
    }
  }
}

/**
 * Validate the shared shape of a scoped parts, faces or geometry query:
 * strict query fields, at most one of the `groupId`/`partId` scopes,
 * `includeDescendants` only with a group scope, and (when
 * `allowedProjectionFields` is non-null) an allowlisted duplicate-free
 * `fields` list. `additionalAllowedFields` names query-specific fields
 * (geometry's `rankBy`) that scoped queries do not carry.
 */
function validateScopedInspectionQuery(
  value: Record<string, unknown>,
  allowedProjectionFields: readonly string[] | null,
  issues: InspectionQueryIssue[],
  additionalAllowedFields: readonly string[] = [],
): void {
  for (const field of Object.keys(value)) {
    if (
      ![
        'kind',
        'groupId',
        'partId',
        'includeDescendants',
        ...(allowedProjectionFields !== null ? ['fields'] : []),
        ...additionalAllowedFields,
        'cursor',
      ].includes(field)
    ) {
      issues.push(
        inspectionQueryIssue(
          `${field}`,
          field,
          `unknown query field "${field}"`,
        ),
      )
    }
  }
  if ('groupId' in value) {
    validateInspectionReference(value.groupId, 'groupId', 'groupId', issues)
  }
  if ('partId' in value) {
    validateInspectionReference(value.partId, 'partId', 'partId', issues)
  }
  if ('groupId' in value && 'partId' in value) {
    issues.push(
      inspectionQueryIssue(
        'partId',
        'partId',
        'groupId and partId scopes are mutually exclusive',
      ),
    )
  }
  if ('includeDescendants' in value) {
    if (typeof value.includeDescendants !== 'boolean') {
      issues.push(
        inspectionQueryIssue(
          'includeDescendants',
          'includeDescendants',
          'expected a boolean',
        ),
      )
    } else if (!('groupId' in value)) {
      issues.push(
        inspectionQueryIssue(
          'includeDescendants',
          'includeDescendants',
          'includeDescendants requires a groupId scope',
        ),
      )
    }
  }
  if (allowedProjectionFields !== null && 'fields' in value) {
    const projectionRepair = {
      allowedValues: [...allowedProjectionFields],
      example: JSON.stringify(
        allowedProjectionFields === PART_INSPECTION_FIELDS
          ? { kind: 'parts', fields: ['id', 'name'] }
          : { kind: 'faces', fields: ['id', 'baseColor'] },
      ),
      reference: modelingReferenceCall({ topic: 'query' }),
      guidance:
        'Projection fields must be unique names from the allowed values; omit fields to return every field.',
    }
    if (!Array.isArray(value.fields)) {
      issues.push(
        inspectionQueryIssue(
          'fields',
          'fields',
          'expected an array of field names',
          projectionRepair,
        ),
      )
    } else {
      const seen = new Set<string>()
      value.fields.forEach((field, index) => {
        const path = `fields[${index}]`
        if (typeof field !== 'string') {
          issues.push(
            inspectionQueryIssue(
              path,
              'fields',
              'expected a field name string',
              projectionRepair,
            ),
          )
        } else if (!(allowedProjectionFields as readonly string[]).includes(field)) {
          issues.push(
            inspectionQueryIssue(
              path,
              'fields',
              `unknown field "${field}"`,
              projectionRepair,
            ),
          )
        } else if (seen.has(field)) {
          issues.push(
            inspectionQueryIssue(
              path,
              'fields',
              `duplicate field "${field}"`,
              projectionRepair,
            ),
          )
        } else {
          seen.add(field)
        }
      })
    }
  }
  if ('cursor' in value) {
    validateInspectionCursor(value.cursor, 'cursor', issues)
  }
}

/**
 * Validate one inspection query. Returns every invalid-arguments problem and
 * an empty array for a valid `SceneInspectionQuery`. Revision and offset
 * lookup against the current document belongs to the inspection slice.
 */
export function validateInspectionQuery(value: unknown): InspectionQueryIssue[] {
  const issues: InspectionQueryIssue[] = []

  if (!isRecord(value)) {
    issues.push(
      inspectionQueryIssue('$', '$', 'expected an inspection query object'),
    )
    return issues
  }

  if (!('kind' in value)) {
    issues.push(
      inspectionQueryIssue('kind', 'kind', 'missing query kind'),
    )
    return issues
  }

  if (typeof value.kind !== 'string') {
    issues.push(
      inspectionQueryIssue('kind', 'kind', 'expected a query kind string'),
    )
    return issues
  }

  switch (value.kind) {
    case 'summary': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'groups': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'parentGroupId', 'includeDescendants', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('parentGroupId' in value) {
        validateInspectionReference(
          value.parentGroupId,
          'parentGroupId',
          'parentGroupId',
          issues,
        )
      }
      if ('includeDescendants' in value) {
        if (typeof value.includeDescendants !== 'boolean') {
          issues.push(
            inspectionQueryIssue(
              'includeDescendants',
              'includeDescendants',
              'expected a boolean',
            ),
          )
        } else if (!('parentGroupId' in value)) {
          issues.push(
            inspectionQueryIssue(
              'includeDescendants',
              'includeDescendants',
              'includeDescendants requires parentGroupId',
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'parts': {
      validateScopedInspectionQuery(value, PART_INSPECTION_FIELDS, issues)
      return issues
    }
    case 'faces': {
      validateScopedInspectionQuery(value, FACE_INSPECTION_FIELDS, issues)
      return issues
    }
    case 'geometry': {
      validateScopedInspectionQuery(value, null, issues, [
        'rankBy',
        'surfaceNodeIds',
        'detailPairs',
        'surfaceTolerance',
        'surfaceAngleToleranceDegrees',
      ])
      if ('surfaceNodeIds' in value) {
        if (!Array.isArray(value.surfaceNodeIds)) {
          issues.push(
            inspectionQueryIssue(
              'surfaceNodeIds',
              'surfaceNodeIds',
              'expected an array of stored part id strings',
            ),
          )
        } else if (
          value.surfaceNodeIds.length < 1
          || value.surfaceNodeIds.length > MAX_SURFACE_NODES
        ) {
          issues.push(
            inspectionQueryIssue(
              'surfaceNodeIds',
              'surfaceNodeIds',
              `expected 1 to ${MAX_SURFACE_NODES} stored part ids`,
            ),
          )
        } else {
          const seen = new Set<string>()
          value.surfaceNodeIds.forEach((nodeId, index) => {
            validateInspectionReference(
              nodeId,
              `surfaceNodeIds[${index}]`,
              'surfaceNodeIds',
              issues,
            )
            if (typeof nodeId === 'string') {
              if (seen.has(nodeId)) {
                issues.push(
                  inspectionQueryIssue(
                    `surfaceNodeIds[${index}]`,
                    'surfaceNodeIds',
                    `duplicate surface node id "${nodeId}"`,
                  ),
                )
              }
              seen.add(nodeId)
            }
          })
        }
      }
      if ('detailPairs' in value) {
        if (!Array.isArray(value.detailPairs)) {
          issues.push(
            inspectionQueryIssue(
              'detailPairs',
              'detailPairs',
              'expected an array of {detailId,supportId} objects',
            ),
          )
        } else if (
          value.detailPairs.length < 1
          || value.detailPairs.length > MAX_SURFACE_DETAIL_PAIRS
        ) {
          issues.push(
            inspectionQueryIssue(
              'detailPairs',
              'detailPairs',
              `expected 1 to ${MAX_SURFACE_DETAIL_PAIRS} detail pairs`,
            ),
          )
        } else {
          const seen = new Set<string>()
          value.detailPairs.forEach((pair, index) => {
            if (!isRecord(pair)) {
              issues.push(
                inspectionQueryIssue(
                  `detailPairs[${index}]`,
                  'detailPairs',
                  'expected a {detailId,supportId} object',
                ),
              )
              return
            }
            for (const field of Object.keys(pair)) {
              if (!['detailId', 'supportId'].includes(field)) {
                issues.push(
                  inspectionQueryIssue(
                    `detailPairs[${index}].${field}`,
                    'detailPairs',
                    `unknown detail pair field "${field}"`,
                  ),
                )
              }
            }
            if (!('detailId' in pair)) {
              issues.push(
                inspectionQueryIssue(
                  `detailPairs[${index}].detailId`,
                  'detailPairs',
                  'missing detailId',
                ),
              )
            } else {
              validateInspectionReference(
                pair.detailId,
                `detailPairs[${index}].detailId`,
                'detailPairs',
                issues,
              )
            }
            if (!('supportId' in pair)) {
              issues.push(
                inspectionQueryIssue(
                  `detailPairs[${index}].supportId`,
                  'detailPairs',
                  'missing supportId',
                ),
              )
            } else {
              validateInspectionReference(
                pair.supportId,
                `detailPairs[${index}].supportId`,
                'detailPairs',
                issues,
              )
            }
            if (
              typeof pair.detailId === 'string'
              && typeof pair.supportId === 'string'
              && pair.detailId === pair.supportId
            ) {
              issues.push(
                inspectionQueryIssue(
                  `detailPairs[${index}].supportId`,
                  'detailPairs',
                  'detailId and supportId must differ',
                ),
              )
            }
            if (
              typeof pair.detailId === 'string'
              && typeof pair.supportId === 'string'
            ) {
              const key = `${pair.detailId}\u0000${pair.supportId}`
              if (seen.has(key)) {
                issues.push(
                  inspectionQueryIssue(
                    `detailPairs[${index}]`,
                    'detailPairs',
                    'duplicate detail pair',
                  ),
                )
              }
              seen.add(key)
            }
          })
        }
      }
      for (const field of [
        'surfaceTolerance',
        'surfaceAngleToleranceDegrees',
      ] as const) {
        if (!(field in value)) continue
        const maximum =
          field === 'surfaceTolerance'
            ? MAX_SURFACE_TOLERANCE
            : MAX_SURFACE_ANGLE_TOLERANCE_DEGREES
        if (
          typeof value[field] !== 'number'
          || !Number.isFinite(value[field])
          || value[field] < 0
          || value[field] > maximum
        ) {
          issues.push(
            inspectionQueryIssue(
              field,
              field,
              `expected a finite number from 0 to ${maximum}`,
            ),
          )
        }
        if (!('surfaceNodeIds' in value) && !('detailPairs' in value)) {
          issues.push(
            inspectionQueryIssue(
              field,
              field,
              `${field} requires surfaceNodeIds or detailPairs`,
            ),
          )
        }
      }
      if ('rankBy' in value) {
        if (
          typeof value.rankBy !== 'string' ||
          !(GEOMETRY_RANK_BY_VALUES as readonly string[]).includes(value.rankBy)
        ) {
          issues.push(
            inspectionQueryIssue(
              'rankBy',
              'rankBy',
              'expected rankBy "triangles", "polygons" or "vertices"',
              {
                guidance: 'Choose one of the allowed geometry ranking values.',
                allowedValues: [...GEOMETRY_RANK_BY_VALUES],
                example: JSON.stringify({
                  kind: 'geometry',
                  rankBy: 'triangles',
                }),
                reference: modelingReferenceCall({ topic: 'query' }),
              },
            ),
          )
        }
      }
      return issues
    }
    case 'export-budget':
    case 'viewport-stats': {
      for (const field of Object.keys(value)) {
        if (field !== 'kind' && !(value.kind === 'viewport-stats' && field === 'playbackWindowMs')) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (value.kind === 'viewport-stats' && 'playbackWindowMs' in value &&
          (!Number.isSafeInteger(value.playbackWindowMs) || (value.playbackWindowMs as number) < 250 || (value.playbackWindowMs as number) > 5000)) {
        issues.push(inspectionQueryIssue('playbackWindowMs', String(value.playbackWindowMs), 'playbackWindowMs must be an integer from 250 through 5000'))
      }
      return issues
    }
    case 'materials': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'relief-pages': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'instances': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'node-metadata': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'nodeId'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('nodeId' in value)) {
        issues.push(
          inspectionQueryIssue('nodeId', 'nodeId', 'missing nodeId'),
        )
      } else {
        validateInspectionReference(value.nodeId, 'nodeId', 'nodeId', issues)
      }
      return issues
    }
    case 'spatial': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'nodeId', 'groupId', 'includeDescendants', 'clipId', 'frame', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      const hasNodeId = 'nodeId' in value
      const hasGroupId = 'groupId' in value
      if (hasNodeId && hasGroupId) {
        issues.push(
          inspectionQueryIssue(
            'groupId',
            'groupId',
            'nodeId and groupId scopes are mutually exclusive',
          ),
        )
      } else if (!hasNodeId && !hasGroupId) {
        issues.push(
          inspectionQueryIssue('nodeId', 'nodeId', 'missing nodeId'),
        )
      }
      if (hasNodeId) {
        validateInspectionReference(value.nodeId, 'nodeId', 'nodeId', issues)
      }
      if (hasGroupId) {
        validateInspectionReference(value.groupId, 'groupId', 'groupId', issues)
      }
      if (
        'includeDescendants' in value
        && typeof value.includeDescendants !== 'boolean'
      ) {
        issues.push(
          inspectionQueryIssue(
            'includeDescendants',
            'includeDescendants',
            'expected a boolean',
          ),
        )
      }
      if ('clipId' in value) {
        validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
        if (!('frame' in value)) {
          issues.push(
            inspectionQueryIssue('frame', 'frame', 'missing frame for clipId'),
          )
        }
      }
      if ('frame' in value) {
        const frame = value.frame
        if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) {
          issues.push(
            inspectionQueryIssue(
              'frame',
              'frame',
              'expected a nonnegative safe integer frame',
            ),
          )
        }
      }
      if ('cursor' in value) {
        if (!hasGroupId || hasNodeId) {
          issues.push(
            inspectionQueryIssue(
              'cursor',
              'cursor',
              'cursor is only valid for group scope spatial rows',
            ),
          )
        } else if (!isRecord(value.cursor)) {
          issues.push(
            inspectionQueryIssue(
              'cursor',
              'cursor',
              'expected a { revision, offset } cursor object',
            ),
          )
        } else {
          const cursor = value.cursor
          for (const field of Object.keys(cursor)) {
            if (!['revision', 'offset', 'frame', 'clipId'].includes(field)) {
              issues.push(
                inspectionQueryIssue(
                  `cursor.${field}`,
                  'cursor',
                  `unknown cursor field "${field}"`,
                ),
              )
            }
          }
          if (!('revision' in cursor) || !isRevision(cursor.revision)) {
            issues.push(
              inspectionQueryIssue(
                'cursor.revision',
                'cursor',
                'expected a nonnegative safe integer revision',
              ),
            )
          }
          if (
            !('offset' in cursor)
            || typeof cursor.offset !== 'number'
            || !Number.isSafeInteger(cursor.offset)
            || cursor.offset <= 0
          ) {
            issues.push(
              inspectionQueryIssue(
                'cursor.offset',
                'cursor',
                'expected a positive safe integer offset',
              ),
            )
          }
          if (
            'frame' in cursor
            && cursor.frame !== null
            && (typeof cursor.frame !== 'number'
              || !Number.isSafeInteger(cursor.frame)
              || cursor.frame < 0)
          ) {
            issues.push(
              inspectionQueryIssue(
                'cursor.frame',
                'cursor',
                'expected a nonnegative safe integer frame or null',
              ),
            )
          }
          if (
            'clipId' in cursor
            && cursor.clipId !== null
            && (typeof cursor.clipId !== 'string' || cursor.clipId.trim().length === 0)
          ) {
            issues.push(
              inspectionQueryIssue(
                'cursor.clipId',
                'cursor',
                'expected a nonblank clip id string or null',
              ),
            )
          }
        }
      }
      return issues
    }
    case 'surface-analysis': {
      validateScopedInspectionQuery(value, null, issues, ['includeSheetEvidence'])
      if (
        'includeSheetEvidence' in value
        && typeof value.includeSheetEvidence !== 'boolean'
      ) {
        issues.push(
          inspectionQueryIssue(
            'includeSheetEvidence',
            'includeSheetEvidence',
            'expected a boolean',
          ),
        )
      }
      return issues
    }
    case 'solid-palette': {
      validateScopedInspectionQuery(value, null, issues, [])
      return issues
    }
    case 'color-consolidation-proposal': {
      for (const field of Object.keys(value)) {
        if (
          ![
            'kind',
            'groupId',
            'partId',
            'includeDescendants',
            'maxChannelDelta',
          ].includes(field)
        ) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('groupId' in value) {
        validateInspectionReference(value.groupId, 'groupId', 'groupId', issues)
      }
      if ('partId' in value) {
        validateInspectionReference(value.partId, 'partId', 'partId', issues)
      }
      if ('groupId' in value && 'partId' in value) {
        issues.push(
          inspectionQueryIssue(
            'partId',
            'partId',
            'groupId and partId scopes are mutually exclusive',
          ),
        )
      }
      if ('includeDescendants' in value) {
        if (typeof value.includeDescendants !== 'boolean') {
          issues.push(
            inspectionQueryIssue(
              'includeDescendants',
              'includeDescendants',
              'expected a boolean',
            ),
          )
        } else if (!('groupId' in value)) {
          issues.push(
            inspectionQueryIssue(
              'includeDescendants',
              'includeDescendants',
              'includeDescendants requires a groupId scope',
            ),
          )
        }
      }
      if (!('maxChannelDelta' in value)) {
        issues.push(
          inspectionQueryIssue(
            'maxChannelDelta',
            'maxChannelDelta',
            'missing maxChannelDelta',
          ),
        )
      } else {
        const delta = value.maxChannelDelta
        if (
          typeof delta !== 'number'
          || !Number.isSafeInteger(delta)
          || delta < 0
          || delta > 255
        ) {
          issues.push(
            inspectionQueryIssue(
              'maxChannelDelta',
              'maxChannelDelta',
              'expected an integer maxChannelDelta in 0..255',
            ),
          )
        }
      }
      return issues
    }
    case 'motion-analysis': {
      if ('autoPairs' in value && typeof value.autoPairs !== 'boolean')
        issues.push(inspectionQueryIssue('autoPairs', 'autoPairs', 'expected boolean'))
      for (const field of Object.keys(value)) {
        if (
          ![
            'kind',
            'clipId',
            'targetIds', 'autoPairs',
            'relativeTo',
            'frameRange',
            'pairs',
            'tolerance',
            'clearance',
          ].includes(field)
        ) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('clipId' in value)) {
        issues.push(
          inspectionQueryIssue('clipId', 'clipId', 'missing clipId'),
        )
      } else {
        validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
      }
      if (!('targetIds' in value)) {
        issues.push(
          inspectionQueryIssue('targetIds', 'targetIds', 'missing targetIds'),
        )
      } else if (!Array.isArray(value.targetIds)) {
        issues.push(
          inspectionQueryIssue(
            'targetIds',
            'targetIds',
            'expected an array of stored part or group id strings',
          ),
        )
      } else if (
        value.targetIds.length < 1
        || value.targetIds.length > MAX_MOTION_ANALYSIS_TARGETS
      ) {
        issues.push(
          inspectionQueryIssue(
            'targetIds',
            'targetIds',
            `expected 1 to ${MAX_MOTION_ANALYSIS_TARGETS} distinct target ids`,
          ),
        )
      } else {
        const seen = new Set<string>()
        value.targetIds.forEach((targetId, index) => {
          validateInspectionReference(
            targetId,
            `targetIds[${index}]`,
            'targetIds',
            issues,
          )
          if (typeof targetId === 'string') {
            if (seen.has(targetId)) {
              issues.push(
                inspectionQueryIssue(
                  `targetIds[${index}]`,
                  'targetIds',
                  `duplicate target id "${targetId}"`,
                ),
              )
            }
            seen.add(targetId)
          }
        })
      }
      if ('relativeTo' in value) {
        validateInspectionReference(
          value.relativeTo,
          'relativeTo',
          'relativeTo',
          issues,
        )
      }
      for (const field of ['tolerance', 'clearance'] as const) {
        if (!(field in value)) continue
        const threshold = value[field]
        if (
          typeof threshold !== 'number'
          || !Number.isFinite(threshold)
          || threshold < 0
        ) {
          issues.push(
            inspectionQueryIssue(
              field,
              field,
              `expected a nonnegative finite ${field} in world metres`,
            ),
          )
        }
      }
      if ('pairs' in value) {
        if (!Array.isArray(value.pairs)) {
          issues.push(
            inspectionQueryIssue(
              'pairs',
              'pairs',
              'expected an array of 1 to 16 { partIds, tolerance?, clearance? } pair objects',
            ),
          )
        } else if (
          value.pairs.length < 1
          || value.pairs.length > MAX_MOTION_ANALYSIS_PAIRS
        ) {
          issues.push(
            inspectionQueryIssue(
              'pairs',
              'pairs',
              `expected 1 to ${MAX_MOTION_ANALYSIS_PAIRS} distinct explicit pairs`,
            ),
          )
        } else {
          const seenPairs = new Set<string>()
          value.pairs.forEach((pair, index) => {
            const pairPath = `pairs[${index}]`
            if (!isRecord(pair)) {
              issues.push(
                inspectionQueryIssue(
                  pairPath,
                  'pairs',
                  'expected a { partIds, tolerance?, clearance? } pair object',
                ),
              )
              return
            }
            for (const field of Object.keys(pair)) {
              if (!['partIds', 'tolerance', 'clearance'].includes(field)) {
                issues.push(
                  inspectionQueryIssue(
                    `${pairPath}.${field}`,
                    'pairs',
                    `unknown pair field "${field}"`,
                  ),
                )
              }
            }
            if (!('partIds' in pair)) {
              issues.push(
                inspectionQueryIssue(
                  `${pairPath}.partIds`,
                  'pairs',
                  'missing partIds',
                ),
              )
            } else if (
              !Array.isArray(pair.partIds)
              || pair.partIds.length !== 2
            ) {
              issues.push(
                inspectionQueryIssue(
                  `${pairPath}.partIds`,
                  'pairs',
                  'expected exactly two stored part ids',
                ),
              )
            } else {
              pair.partIds.forEach((partId, partIndex) => {
                validateInspectionReference(
                  partId,
                  `${pairPath}.partIds[${partIndex}]`,
                  'pairs',
                  issues,
                )
              })
              if (
                typeof pair.partIds[0] === 'string'
                && typeof pair.partIds[1] === 'string'
              ) {
                if (pair.partIds[0] === pair.partIds[1]) {
                  issues.push(
                    inspectionQueryIssue(
                      `${pairPath}.partIds`,
                      'pairs',
                      'pair partIds must name two distinct parts',
                    ),
                  )
                } else {
                  const key = [pair.partIds[0], pair.partIds[1]].sort().join('\u0000')
                  if (seenPairs.has(key)) {
                    issues.push(
                      inspectionQueryIssue(
                        `${pairPath}.partIds`,
                        'pairs',
                        'duplicate explicit pair',
                      ),
                    )
                  }
                  seenPairs.add(key)
                }
              }
            }
            for (const field of ['tolerance', 'clearance'] as const) {
              if (!(field in pair)) continue
              const threshold = pair[field]
              if (
                typeof threshold !== 'number'
                || !Number.isFinite(threshold)
                || threshold < 0
              ) {
                issues.push(
                  inspectionQueryIssue(
                    `${pairPath}.${field}`,
                    'pairs',
                    `expected a nonnegative finite ${field} in world metres`,
                  ),
                )
              }
            }
          })
        }
      }
      if (!('frameRange' in value)) {
        issues.push(
          inspectionQueryIssue('frameRange', 'frameRange', 'missing frameRange'),
        )
      } else if (!isRecord(value.frameRange)) {
        issues.push(
          inspectionQueryIssue(
            'frameRange',
            'frameRange',
            'expected a { start, end, step } frame range object',
          ),
        )
      } else {
        const range = value.frameRange
        for (const field of Object.keys(range)) {
          if (!['start', 'end', 'step'].includes(field)) {
            issues.push(
              inspectionQueryIssue(
                `frameRange.${field}`,
                'frameRange',
                `unknown frame range field "${field}"`,
              ),
            )
          }
        }
        let validBounds = true
        for (const field of ['start', 'end'] as const) {
          if (!(field in range)) {
            issues.push(
              inspectionQueryIssue(
                `frameRange.${field}`,
                'frameRange',
                `missing ${field}`,
              ),
            )
            validBounds = false
          } else if (
            typeof range[field] !== 'number'
            || !Number.isSafeInteger(range[field])
            || range[field] < 0
          ) {
            issues.push(
              inspectionQueryIssue(
                `frameRange.${field}`,
                'frameRange',
                'expected a nonnegative safe integer frame',
              ),
            )
            validBounds = false
          }
        }
        let validStep = true
        if (!('step' in range)) {
          issues.push(
            inspectionQueryIssue(
              'frameRange.step',
              'frameRange',
              'missing step',
            ),
          )
          validStep = false
        } else if (
          typeof range.step !== 'number'
          || !Number.isSafeInteger(range.step)
          || range.step <= 0
        ) {
          issues.push(
            inspectionQueryIssue(
              'frameRange.step',
              'frameRange',
              'expected a positive safe integer frame step',
            ),
          )
          validStep = false
        }
        if (
          validBounds
          && typeof range.start === 'number'
          && typeof range.end === 'number'
          && range.start > range.end
        ) {
          issues.push(
            inspectionQueryIssue(
              'frameRange.start',
              'frameRange',
              'frameRange.start must be less than or equal to frameRange.end',
            ),
          )
        } else if (
          validBounds
          && validStep
          && typeof range.start === 'number'
          && typeof range.end === 'number'
          && typeof range.step === 'number'
          && range.start <= range.end
        ) {
          const count =
            Math.floor((range.end - range.start) / range.step) + 1
            + ((range.end - range.start) % range.step === 0 ? 0 : 1)
          if (!Number.isSafeInteger(count)) {
            issues.push(
              inspectionQueryIssue(
                'frameRange',
                'frameRange',
                'sampled frame count exceeds the safe integer range',
              ),
            )
          }
        }
      }
      return issues
    }
    case 'delete-group-preview': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'groupId', 'subtree'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('groupId' in value)) {
        issues.push(
          inspectionQueryIssue('groupId', 'groupId', 'missing groupId'),
        )
      } else {
        validateInspectionReference(value.groupId, 'groupId', 'groupId', issues)
      }
      if ('subtree' in value && typeof value.subtree !== 'boolean') {
        issues.push(
          inspectionQueryIssue(
            'subtree',
            'subtree',
            'expected a boolean subtree value',
          ),
        )
      }
      return issues
    }
    case 'socket-fit': {
      for (const field of Object.keys(value)) {
        if (
          ![
            'kind',
            'movingRootId',
            'movingSocketId',
            'targetSocketId',
            'rollDegrees',
            'offset',
          ].includes(field)
        ) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      for (const field of [
        'movingRootId',
        'movingSocketId',
        'targetSocketId',
      ] as const) {
        if (!(field in value)) {
          issues.push(
            inspectionQueryIssue(field, field, `missing ${field}`),
          )
        } else {
          validateInspectionReference(value[field], field, field, issues)
        }
      }
      if (
        'rollDegrees' in value &&
        (typeof value.rollDegrees !== 'number' ||
          !Number.isFinite(value.rollDegrees))
      ) {
        issues.push(
          inspectionQueryIssue(
            'rollDegrees',
            'rollDegrees',
            'expected a finite rollDegrees number',
          ),
        )
      }
      if ('offset' in value) {
        const offset = value.offset
        if (
          typeof offset !== 'object' ||
          offset === null ||
          Array.isArray(offset) ||
          (offset as Record<string, unknown>).x === undefined ||
          typeof (offset as Record<string, unknown>).x !== 'number' ||
          !Number.isFinite((offset as Record<string, unknown>).x) ||
          typeof (offset as Record<string, unknown>).y !== 'number' ||
          !Number.isFinite((offset as Record<string, unknown>).y) ||
          typeof (offset as Record<string, unknown>).z !== 'number' ||
          !Number.isFinite((offset as Record<string, unknown>).z)
        ) {
          issues.push(
            inspectionQueryIssue(
              'offset',
              'offset',
              'expected a finite { x, y, z } offset vector',
            ),
          )
        }
      }
      return issues
    }
    case 'bulk-edit-preview': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'scope'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('scope' in value)) {
        issues.push(inspectionQueryIssue('scope', 'scope', 'missing scope'))
      } else {
        validateInspectionBulkPartScope(value.scope, 'scope', issues)
      }
      return issues
    }
    case 'weld-preview': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'baseRevision', 'command'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('baseRevision' in value)) {
        issues.push(
          inspectionQueryIssue(
            'baseRevision',
            'baseRevision',
            'missing baseRevision',
          ),
        )
      } else if (!isRevision(value.baseRevision)) {
        issues.push(
          inspectionQueryIssue(
            'baseRevision',
            'baseRevision',
            'expected a non-negative safe integer revision',
          ),
        )
      }
      if (!('command' in value)) {
        issues.push(
          inspectionQueryIssue('command', 'command', 'missing command'),
        )
      } else if (!isRecord(value.command)) {
        issues.push(
          inspectionQueryIssue(
            'command',
            'command',
            'expected a weld-parts command object',
          ),
        )
      }
      // Command shape stays deferred to the native preview/planner so a
      // rejected command reports the same issue codes and paths as apply.
      return issues
    }
    case 'edit-batch-preflight': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'baseRevision', 'commands', 'chunks'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('baseRevision' in value)) {
        issues.push(
          inspectionQueryIssue(
            'baseRevision',
            'baseRevision',
            'missing baseRevision',
          ),
        )
      } else if (!isRevision(value.baseRevision)) {
        issues.push(
          inspectionQueryIssue(
            'baseRevision',
            'baseRevision',
            'expected a non-negative safe integer revision',
          ),
        )
      }
      // Command and chunk shape stays deferred to the preflight itself so a
      // rejected envelope reports the same issue paths an apply would return.
      const hasCommands = 'commands' in value
      const hasChunks = 'chunks' in value
      if (hasCommands && hasChunks) {
        issues.push(
          inspectionQueryIssue(
            'chunks',
            'chunks',
            'expected exactly one of commands or chunks',
          ),
        )
      } else if (!hasCommands && !hasChunks) {
        issues.push(
          inspectionQueryIssue(
            'commands',
            'commands',
            'missing commands or chunks',
          ),
        )
      } else if (hasCommands && !Array.isArray(value.commands)) {
        issues.push(
          inspectionQueryIssue(
            'commands',
            'commands',
            'expected a commands array',
          ),
        )
      } else if (hasChunks && !Array.isArray(value.chunks)) {
        issues.push(
          inspectionQueryIssue(
            'chunks',
            'chunks',
            'expected a chunks array',
          ),
        )
      }
      return issues
    }
    case 'simplify-job': {
      if (value.action === 'start' && !('cursor' in value)) {
        validateScopedInspectionQuery(value, null, issues, ['action', 'rankSavings', 'targetRatio'])
        if ('targetRatio' in value && (!isFiniteNumber(value.targetRatio) || value.targetRatio <= 0 || value.targetRatio >= 1))
          issues.push(inspectionQueryIssue('targetRatio', 'targetRatio', 'expected a ratio between zero and one'))
        if ('rankSavings' in value && typeof value.rankSavings !== 'boolean') {
          issues.push(inspectionQueryIssue('rankSavings', 'rankSavings', 'expected a boolean'))
        }
      } else if (
        !['status', 'result', 'cancel'].includes(String(value.action)) ||
        typeof value.action !== 'string' ||
        typeof value.jobId !== 'string' || !value.jobId.trim() ||
        Object.keys(value).some(field => !['kind', 'action', 'jobId', 'offset'].includes(field)) ||
        ('offset' in value && (value.action !== 'result' || typeof value.offset !== 'number' ||
          !Number.isSafeInteger(value.offset) || value.offset < 0))
      ) issues.push(inspectionQueryIssue('action', 'action', 'invalid simplify job action or fields'))
      return issues
    }
    case 'simplify-preview': {
      validateScopedInspectionQuery(value, null, issues, ['batched'])
      validatePreviewBatchQuery(value, issues)
      return issues
    }
    case 'pack-preview': {
      validateScopedInspectionQuery(value, null, issues, [
        'solidIslandSize',
        'gutter',
      ])
      if ('solidIslandSize' in value) {
        if (
          typeof value.solidIslandSize !== 'number' ||
          !Number.isSafeInteger(value.solidIslandSize) ||
          value.solidIslandSize < 2 ||
          value.solidIslandSize > 256
        ) {
          issues.push(
            inspectionQueryIssue(
              'solidIslandSize',
              'solidIslandSize',
              'expected an integer solidIslandSize from 2 to 256',
            ),
          )
        }
      }
      if ('gutter' in value) {
        if (
          typeof value.gutter !== 'number' ||
          !Number.isSafeInteger(value.gutter) ||
          value.gutter < 0 ||
          value.gutter > 8
        ) {
          issues.push(
            inspectionQueryIssue(
              'gutter',
              'gutter',
              'expected an integer gutter from 0 to 8',
            ),
          )
        }
      }
      return issues
    }
    case 'primitive-segments-preview': {
      validateScopedInspectionQuery(value, null, issues, ['segments', 'batched'])
      validatePreviewBatchQuery(value, issues)
      if (!('segments' in value)) {
        issues.push(
          inspectionQueryIssue('segments', 'segments', 'missing segments'),
        )
      } else if (
        typeof value.segments !== 'number' ||
        !(ROUND_PRIMITIVE_SEGMENT_VALUES as readonly number[]).includes(value.segments)
      ) {
        issues.push(
          inspectionQueryIssue(
            'segments',
            'segments',
            `expected segments to be one of ${ROUND_PRIMITIVE_SEGMENT_VALUES.join(', ')}`,
          ),
        )
      }
      return issues
    }
    case 'changes': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'sinceRevision', 'generation', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('sinceRevision' in value)) {
        issues.push(
          inspectionQueryIssue(
            'sinceRevision',
            'sinceRevision',
            'missing sinceRevision',
          ),
        )
      } else if (!isRevision(value.sinceRevision)) {
        issues.push(
          inspectionQueryIssue(
            'sinceRevision',
            'sinceRevision',
            'expected a nonnegative safe integer sinceRevision',
          ),
        )
      }
      if ('generation' in value) {
        validateInspectionReference(
          value.generation,
          'generation',
          'generation',
          issues,
        )
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'clip-track-summary': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'clipId', 'cursor'].includes(field)) {
          issues.push(inspectionQueryIssue(field, field, 'unknown track summary field'))
        }
      }
      validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
      if ('cursor' in value) validateInspectionCursor(value.cursor, 'cursor', issues)
      return issues
    }
    case 'clips': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cursor', 'includeLibraryEligibility'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      if (
        'includeLibraryEligibility' in value &&
        typeof value.includeLibraryEligibility !== 'boolean'
      ) {
        issues.push(
          inspectionQueryIssue(
            'includeLibraryEligibility',
            'includeLibraryEligibility',
            'expected a boolean',
          ),
        )
      }
      return issues
    }
    case 'shared-rig': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'cameras': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cameraId', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('cameraId' in value) {
        validateInspectionReference(value.cameraId, 'cameraId', 'cameraId', issues)
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'camera-keys': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'cameraId', 'clipId', 'frame', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('cameraId' in value)) {
        issues.push(
          inspectionQueryIssue('cameraId', 'cameraId', 'missing cameraId'),
        )
      } else {
        validateInspectionReference(value.cameraId, 'cameraId', 'cameraId', issues)
      }
      if ('clipId' in value) {
        validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
      }
      if ('frame' in value) {
        if (
          typeof value.frame !== 'number' ||
          !Number.isSafeInteger(value.frame) ||
          value.frame < 0
        ) {
          issues.push(
            inspectionQueryIssue(
              'frame',
              'frame',
              'expected a nonnegative safe integer frame',
            ),
          )
        } else if (!('clipId' in value)) {
          issues.push(
            inspectionQueryIssue(
              'frame',
              'frame',
              'frame requires clipId',
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'lighting': {
      for (const field of Object.keys(value)) {
        if (field !== 'kind') {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      return issues
    }
    case 'keys': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'clipId', 'nodeId', 'nodeIds', 'channels', 'includeDescendants', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('clipId' in value)) {
        issues.push(
          inspectionQueryIssue(
            'clipId',
            'clipId',
            'missing clipId',
          ),
        )
      } else {
        validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
      }
      if ('nodeId' in value) {
        validateInspectionReference(value.nodeId, 'nodeId', 'nodeId', issues)
      }
      if ('nodeIds' in value) {
        if (!Array.isArray(value.nodeIds) || value.nodeIds.length < 1 || value.nodeIds.length > 32) {
          issues.push(inspectionQueryIssue('nodeIds', 'nodeIds', 'expected 1-32 distinct stored ids'))
        } else {
          const seen = new Set<string>()
          value.nodeIds.forEach((id, index) => {
            validateInspectionReference(id, `nodeIds[${index}]`, 'nodeIds', issues)
            if (typeof id === 'string' && seen.has(id)) {
              issues.push(inspectionQueryIssue('nodeIds', `nodeIds[${index}]`, 'nodeIds must be distinct'))
            }
            if (typeof id === 'string') seen.add(id)
          })
        }
        if ('nodeId' in value || 'includeDescendants' in value) {
          issues.push(inspectionQueryIssue('nodeIds', 'nodeIds', 'nodeIds cannot be combined with nodeId or includeDescendants'))
        }
      }
      if ('channels' in value) {
        const allowed = ['position', 'rotation', 'scale']
        if (!Array.isArray(value.channels) || value.channels.length < 1 || value.channels.some((channel) => !allowed.includes(channel as string)) || new Set(value.channels).size !== value.channels.length) {
          issues.push(inspectionQueryIssue('channels', 'channels', 'expected a nonempty unique subset of position, rotation, scale'))
        }
      }
      if ('includeDescendants' in value) {
        if (typeof value.includeDescendants !== 'boolean') {
          issues.push(
            inspectionQueryIssue(
              'includeDescendants',
              'includeDescendants',
              'expected a boolean',
            ),
          )
        } else if (!('nodeId' in value)) {
          issues.push(
            inspectionQueryIssue(
              'includeDescendants',
              'includeDescendants',
              'includeDescendants requires nodeId',
            ),
          )
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'face-paint': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'faceId', 'faceRef'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      const hasFaceId = 'faceId' in value
      const hasFaceRef = 'faceRef' in value
      if (hasFaceId && hasFaceRef) {
        issues.push(
          inspectionQueryIssue(
            'faceRef',
            'faceRef',
            'faceId and faceRef are mutually exclusive; supply exactly one',
          ),
        )
      } else if (!hasFaceId && !hasFaceRef) {
        issues.push(
          inspectionQueryIssue('faceId', 'faceId', 'missing faceId'),
        )
      } else if (hasFaceId) {
        validateInspectionReference(value.faceId, 'faceId', 'faceId', issues)
      } else if (!isRecord(value.faceRef)) {
        issues.push(
          inspectionQueryIssue(
            'faceRef',
            'faceRef',
            'expected a { partId, name } face reference record',
          ),
        )
      } else {
        const faceRef = value.faceRef
        for (const field of Object.keys(faceRef)) {
          if (field !== 'partId' && field !== 'name') {
            issues.push(
              inspectionQueryIssue(
                `faceRef.${field}`,
                field,
                `unknown faceRef field "${field}"`,
              ),
            )
          }
        }
        if (!('partId' in faceRef)) {
          issues.push(
            inspectionQueryIssue('faceRef.partId', 'faceRef.partId', 'missing faceRef partId'),
          )
        } else {
          validateInspectionReference(
            faceRef.partId,
            'faceRef.partId',
            'faceRef.partId',
            issues,
          )
        }
        if (!('name' in faceRef)) {
          issues.push(
            inspectionQueryIssue('faceRef.name', 'faceRef.name', 'missing faceRef name'),
          )
        } else if (
          typeof faceRef.name !== 'string'
          || faceRef.name.trim().length === 0
          || faceRef.name.length > MAX_STABLE_ID_LENGTH
          || /\s/.test(faceRef.name)
        ) {
          issues.push(
            inspectionQueryIssue(
              'faceRef.name',
              'faceRef.name',
              'expected a nonblank primitive face suffix without whitespace',
            ),
          )
        }
      }
      return issues
    }
    case 'screen-layout': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'nodeIds', 'cameraId', 'camera', 'width', 'height', 'clipId', 'frame'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('nodeIds' in value)) {
        issues.push(
          inspectionQueryIssue('nodeIds', 'nodeIds', 'missing nodeIds'),
        )
      } else if (!Array.isArray(value.nodeIds)) {
        issues.push(
          inspectionQueryIssue(
            'nodeIds',
            'nodeIds',
            'expected an array of stored node id strings',
          ),
        )
      } else {
        if (value.nodeIds.length < 1) {
          issues.push(
            inspectionQueryIssue(
              'nodeIds',
              'nodeIds',
              'expected at least one node id',
            ),
          )
        } else if (value.nodeIds.length > 64) {
          issues.push(
            inspectionQueryIssue(
              'nodeIds',
              'nodeIds',
              'expected at most 64 node ids',
            ),
          )
        }
        const seen = new Set<string>()
        value.nodeIds.forEach((nodeId, memberIndex) => {
          validateInspectionReference(
            nodeId,
            `nodeIds[${memberIndex}]`,
            'nodeIds',
            issues,
          )
          if (typeof nodeId === 'string') {
            if (seen.has(nodeId)) {
              issues.push(
                inspectionQueryIssue(
                  `nodeIds[${memberIndex}]`,
                  'nodeIds',
                  `duplicate node id "${nodeId}"`,
                ),
              )
            }
            seen.add(nodeId)
          }
        })
      }
      const hasCameraId = 'cameraId' in value
      const hasCamera = 'camera' in value
      if (hasCameraId && hasCamera) {
        issues.push(
          inspectionQueryIssue(
            'camera',
            'camera',
            'cameraId and camera are mutually exclusive; supply exactly one',
          ),
        )
      } else if (!hasCameraId && !hasCamera) {
        issues.push(
          inspectionQueryIssue('camera', 'camera', 'missing camera or cameraId'),
        )
      }
      if (hasCameraId) {
        validateInspectionReference(value.cameraId, 'cameraId', 'cameraId', issues)
      }
      if (hasCamera) {
        const camera = value.camera
        if (!isRecord(camera)) {
          issues.push(
            inspectionQueryIssue('camera', 'camera', 'expected a camera object'),
          )
        } else {
          for (const field of Object.keys(camera)) {
            if (!['position', 'target', 'up', 'projection', 'fovDegrees', 'orthoHeight'].includes(field)) {
              issues.push(
                inspectionQueryIssue(
                  `camera.${field}`,
                  field,
                  `unknown camera field "${field}"`,
                ),
              )
            }
          }
          const finiteVec = (field: 'position' | 'target' | 'up', required: boolean) => {
            if (!(field in camera)) {
              if (required) {
                issues.push(
                  inspectionQueryIssue(
                    `camera.${field}`,
                    `camera.${field}`,
                    `missing camera.${field}`,
                  ),
                )
              }
              return
            }
            const vec = camera[field]
            const valid = isRecord(vec)
              && Number.isFinite(vec.x)
              && Number.isFinite(vec.y)
              && Number.isFinite(vec.z)
            if (!valid) {
              issues.push(
                inspectionQueryIssue(
                  `camera.${field}`,
                  `camera.${field}`,
                  `expected a finite camera.${field} vector`,
                ),
              )
            }
          }
          finiteVec('position', true)
          finiteVec('target', true)
          finiteVec('up', false)
          if (
            'projection' in camera
            && camera.projection !== 'perspective'
            && camera.projection !== 'orthographic'
          ) {
            issues.push(
              inspectionQueryIssue(
                'camera.projection',
                'camera.projection',
                "camera.projection must be 'perspective' or 'orthographic'",
              ),
            )
          }
          if ('fovDegrees' in camera) {
            const fov = camera.fovDegrees
            if (typeof fov !== 'number' || !Number.isFinite(fov) || fov <= 0 || fov >= 180) {
              issues.push(
                inspectionQueryIssue(
                  'camera.fovDegrees',
                  'camera.fovDegrees',
                  'camera.fovDegrees must be finite and > 0 and < 180',
                ),
              )
            }
          }
          if ('orthoHeight' in camera) {
            const height = camera.orthoHeight
            if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
              issues.push(
                inspectionQueryIssue(
                  'camera.orthoHeight',
                  'camera.orthoHeight',
                  'camera.orthoHeight must be finite and > 0',
                ),
              )
            }
          }
          if ('fovDegrees' in camera && 'orthoHeight' in camera) {
            issues.push(
              inspectionQueryIssue(
                'camera.orthoHeight',
                'camera.orthoHeight',
                'camera.fovDegrees is incompatible with camera.orthoHeight',
              ),
            )
          } else if ('fovDegrees' in camera && camera.projection === 'orthographic') {
            issues.push(
              inspectionQueryIssue(
                'camera.fovDegrees',
                'camera.fovDegrees',
                'camera.fovDegrees is incompatible with camera.projection orthographic',
              ),
            )
          } else if ('orthoHeight' in camera && camera.projection === 'perspective') {
            issues.push(
              inspectionQueryIssue(
                'camera.orthoHeight',
                'camera.orthoHeight',
                'camera.orthoHeight is incompatible with camera.projection perspective',
              ),
            )
          }
        }
      }
      for (const field of ['width', 'height'] as const) {
        if (field in value) {
          const dimension = value[field]
          if (
            typeof dimension !== 'number'
            || !Number.isSafeInteger(dimension)
            || dimension < 16
            || dimension > 1024
          ) {
            issues.push(
              inspectionQueryIssue(
                field,
                field,
                `expected a safe integer ${field} from 16 to 1024`,
              ),
            )
          }
        }
      }
      if ('clipId' in value) {
        validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
        if (!('frame' in value)) {
          issues.push(
            inspectionQueryIssue('frame', 'frame', 'missing frame for clipId'),
          )
        }
      }
      if ('frame' in value) {
        const frame = value.frame
        if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) {
          issues.push(
            inspectionQueryIssue(
              'frame',
              'frame',
              'expected a nonnegative safe integer frame',
            ),
          )
        }
      }
      return issues
    }
    case 'asset-check': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'rootGroupId', 'limits', 'selectedClipIds', 'mode'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('selectedClipIds' in value) {
        const sel = value.selectedClipIds
        if (!Array.isArray(sel) || sel.some((v) => typeof v !== 'string' || v.trim() === '')) {
          issues.push(inspectionQueryIssue('selectedClipIds', 'selectedClipIds', 'expected selectedClipIds to be an array of nonblank strings'))
        }
      }
      if ('mode' in value && !['model-with-animations', 'model-only', 'animation-library'].includes(value.mode as string)) {
        issues.push(inspectionQueryIssue('mode', 'mode', 'expected mode to be model-with-animations, model-only or animation-library'))
      }
      if (!('rootGroupId' in value)) {
        issues.push(
          inspectionQueryIssue('rootGroupId', 'rootGroupId', 'missing rootGroupId'),
        )
      } else {
        validateInspectionReference(value.rootGroupId, 'rootGroupId', 'rootGroupId', issues)
      }
      if ('limits' in value) {
        const limits = value.limits
        if (!isRecord(limits)) {
          issues.push(
            inspectionQueryIssue('limits', 'limits', 'expected a limits object'),
          )
        } else {
          for (const field of Object.keys(limits)) {
            if (!['maxSpanM', 'maxMeshes', 'maxSurfaces', 'maxTriangles', 'maxMaterials', 'maxTextures'].includes(field)) {
              issues.push(
                inspectionQueryIssue(
                  `limits.${field}`,
                  'limits',
                  `unknown limits field "${field}"`,
                ),
              )
            }
          }
          if (
            'maxSpanM' in limits &&
            (typeof limits.maxSpanM !== 'number' ||
              !Number.isFinite(limits.maxSpanM) ||
              limits.maxSpanM <= 0)
          ) {
            issues.push(
              inspectionQueryIssue(
                'limits.maxSpanM',
                'limits',
                'expected limits.maxSpanM to be a finite number > 0',
              ),
            )
          }
          for (const field of ['maxMeshes', 'maxSurfaces', 'maxTriangles', 'maxMaterials', 'maxTextures'] as const) {
            if (
              field in limits &&
              (!Number.isSafeInteger(limits[field]) ||
                (limits[field] as number) < 0)
            ) {
              issues.push(
                inspectionQueryIssue(
                  `limits.${field}`,
                  'limits',
                  `expected limits.${field} to be a nonnegative integer`,
                ),
              )
            }
          }
        }
      }
      return issues
    }
    case 'skin-authoring': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'partId', 'groupId', 'includeDescendants', 'clipId', 'frame', 'profile', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('partId' in value && 'groupId' in value) {
        issues.push(inspectionQueryIssue('groupId', 'groupId', 'partId and groupId are mutually exclusive'))
      }
      if ('partId' in value) validateInspectionReference(value.partId, 'partId', 'partId', issues)
      if ('groupId' in value) validateInspectionReference(value.groupId, 'groupId', 'groupId', issues)
      if ('clipId' in value) validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
      if ('includeDescendants' in value && typeof value.includeDescendants !== 'boolean') {
        issues.push(inspectionQueryIssue('includeDescendants', 'includeDescendants', 'expected includeDescendants to be a boolean'))
      }
      if ('frame' in value) {
        if (!('clipId' in value)) {
          issues.push(inspectionQueryIssue('frame', 'frame', 'frame requires clipId'))
        }
        const frame = value.frame
        if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) {
          issues.push(inspectionQueryIssue('frame', 'frame', 'expected a nonnegative safe integer frame'))
        }
      }
      if ('profile' in value && !['full', 'limited', 'legacy'].includes(value.profile as string)) {
        issues.push(inspectionQueryIssue('profile', 'profile', 'expected profile to be full, limited or legacy'))
      }
      if ('cursor' in value) validateInspectionCursor(value.cursor, 'cursor', issues)
      return issues
    }
    case 'uv-layout': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'textureId', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('textureId' in value)) {
        issues.push(
          inspectionQueryIssue('textureId', 'textureId', 'missing textureId'),
        )
      } else {
        validateInspectionReference(value.textureId, 'textureId', 'textureId', issues)
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'sheet-layout': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'textureId'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('textureId' in value)) {
        issues.push(
          inspectionQueryIssue('textureId', 'textureId', 'missing textureId'),
        )
      } else {
        validateInspectionReference(value.textureId, 'textureId', 'textureId', issues)
      }
      return issues
    }
    case 'intersections': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'nodeIds', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('nodeIds' in value) {
        if (!Array.isArray(value.nodeIds)) {
          issues.push(
            inspectionQueryIssue(
              'nodeIds',
              'nodeIds',
              'expected an array of stored part id strings',
            ),
          )
        } else {
          value.nodeIds.forEach((nodeId, index) => {
            validateInspectionReference(
              nodeId,
              `nodeIds[${index}]`,
              'nodeIds',
              issues,
            )
          })
        }
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'contact-graph': {
      validateScopedInspectionQuery(
        value,
        null,
        issues,
        ['anchorIds', 'tolerance', 'nearGap', 'clipId', 'frame'],
      )
      if ('anchorIds' in value) {
        if (!Array.isArray(value.anchorIds)) {
          issues.push(
            inspectionQueryIssue(
              'anchorIds',
              'anchorIds',
              'expected an array of stored part id strings',
            ),
          )
        } else {
          if (value.anchorIds.length > 64) {
            issues.push(
              inspectionQueryIssue(
                'anchorIds',
                'anchorIds',
                'expected at most 64 anchor part ids',
              ),
            )
          }
          value.anchorIds.forEach((anchorId, index) => {
            validateInspectionReference(
              anchorId,
              `anchorIds[${index}]`,
              'anchorIds',
              issues,
            )
          })
        }
      }
      const tolerance = 'tolerance' in value ? value.tolerance : 0
      if (
        typeof tolerance !== 'number'
        || !Number.isFinite(tolerance)
        || tolerance < 0
      ) {
        issues.push(
          inspectionQueryIssue(
            'tolerance',
            'tolerance',
            'expected a finite nonnegative tolerance',
          ),
        )
      }
      const nearGap = 'nearGap' in value ? value.nearGap : 0.05
      if (
        typeof nearGap !== 'number'
        || !Number.isFinite(nearGap)
        || nearGap < 0
      ) {
        issues.push(
          inspectionQueryIssue(
            'nearGap',
            'nearGap',
            'expected a finite nonnegative nearGap',
          ),
        )
      } else if (
        typeof tolerance === 'number'
        && Number.isFinite(tolerance)
        && nearGap < tolerance
      ) {
        issues.push(
          inspectionQueryIssue(
            'nearGap',
            'nearGap',
            'nearGap must be greater than or equal to tolerance',
          ),
        )
      }
      if ('clipId' in value) {
        validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
        if (!('frame' in value)) {
          issues.push(
            inspectionQueryIssue('frame', 'frame', 'missing frame for clipId'),
          )
        }
      }
      if ('frame' in value) {
        if (
          typeof value.frame !== 'number'
          || !Number.isSafeInteger(value.frame)
          || value.frame < 0
        ) {
          issues.push(
            inspectionQueryIssue(
              'frame',
              'frame',
              'expected a nonnegative safe integer frame',
            ),
          )
        }
      }
      return issues
    }
    case 'part-topology': {
      for (const field of Object.keys(value)) {
        if (!['kind', 'partId', 'element', 'cursor'].includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if (!('partId' in value)) {
        issues.push(
          inspectionQueryIssue('partId', 'partId', 'missing partId'),
        )
      } else {
        validateInspectionReference(value.partId, 'partId', 'partId', issues)
      }
      if (!('element' in value)) {
        issues.push(
          inspectionQueryIssue('element', 'element', 'missing element'),
        )
      } else if (
        value.element !== 'vertices' &&
        value.element !== 'edges' &&
        value.element !== 'faces'
      ) {
        issues.push(
          inspectionQueryIssue(
            'element',
            'element',
            'expected element "vertices", "edges" or "faces"',
            {
              guidance: 'Choose one of the allowed part-topology elements.',
              allowedValues: ['vertices', 'edges', 'faces'],
              example: JSON.stringify({
                kind: 'part-topology',
                partId: 'part-1',
                element: 'faces',
              }),
              reference: modelingReferenceCall({ topic: 'query' }),
            },
          ),
        )
      }
      if ('cursor' in value) {
        validateInspectionCursor(value.cursor, 'cursor', issues)
      }
      return issues
    }
    case 'target-preview':
    case 'saved-poses':
    case 'pose-preview': {
      const reject = (field: string, message: string) =>
        issues.push(inspectionQueryIssue(field, field, message))
      for (const field of Object.keys(value)) {
        if (!INSPECTION_QUERY_ALLOWED_FIELDS[value.kind].includes(field)) reject(field, 'unknown query field')
      }
      if (!isRevision(value.baseRevision)) reject('baseRevision', 'expected a non-negative safe integer revision')
      if (value.kind === 'saved-poses') return issues
      validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
      if (value.kind === 'pose-preview') {
        validateInspectionReference(value.poseId, 'poseId', 'poseId', issues)
        if (!isRevision(value.frame)) reject('frame', 'expected a non-negative safe integer')
        if ('toPoseId' in value || 'endFrame' in value || 'overwrite' in value) {
          validateInspectionReference(value.toPoseId, 'toPoseId', 'toPoseId', issues)
          if (!isRevision(value.endFrame) || !isRevision(value.frame) || value.endFrame <= value.frame ||
              'counterparts' in value || ('overwrite' in value && typeof value.overwrite !== 'boolean'))
            reject('endFrame', 'Transition requires ordered frames and two unmirrored saved poses')
        }
        const map = value.counterparts
        if ('counterparts' in value && (!isRecord(map) || Object.keys(map).length === 0 ||
            Object.entries(map).some(([a,b]) => !a.trim() || typeof b !== 'string' || !b.trim()))) {
          reject('counterparts', 'expected a nonempty map of binding names')
        }
        return issues
      }
      for (const field of ['rootId', 'jointId', 'tipId']) {
        validateInspectionReference(value[field], field, field, issues)
      }
      if (!isRevision(value.startFrame) || !isRevision(value.endFrame) || value.startFrame > value.endFrame) {
        reject('startFrame', 'expected an ordered range of non-negative integer frames')
      }
      const vector = (field: string, v: unknown) => {
        if (!isRecord(v) || Object.keys(v).length !== 3 ||
            !['x', 'y', 'z'].every(axis => isFiniteNumber(v[axis]))) reject(field, 'expected a finite xyz vector')
      }
      if (value.target !== null) vector('target', value.target)
      vector('pole', value.pole)
      vector('offset', value.offset)
      if ('aim' in value) {
        const aim = value.aim
        if (!isRecord(aim) || Object.keys(aim).length !== 2) reject('aim', 'expected axis and direction')
        else {
          vector('aim.axis', aim.axis)
          vector('aim.direction', aim.direction)
        }
      }
      return issues
    }
    case 'shot-plan': {
      const allowed = [
        'kind',
        'baseRevision',
        'clipId',
        'views',
        'clearance',
        'width',
        'height',
        'columns',
        'projection',
        'fovDegrees',
        'cameraMode',
        'padding',
        'zoom',
        'targetPartIds',
        'targetGroupIds',
        'repeat',
        'frameStep',
        'fps',
        'startFrame',
        'endFrame',
        'speed',
        'direction',
        'background',
        'paletteBudget',
        'dither',
        'alphaPolicy',
      ]
      for (const field of Object.keys(value)) {
        if (!allowed.includes(field)) {
          issues.push(
            inspectionQueryIssue(
              `${field}`,
              field,
              `unknown query field "${field}"`,
            ),
          )
        }
      }
      if ('baseRevision' in value && !isRevision(value.baseRevision)) {
        issues.push(
          inspectionQueryIssue(
            'baseRevision',
            'baseRevision',
            'expected a non-negative safe integer revision',
          ),
        )
      }
      if (!('clipId' in value)) {
        issues.push(inspectionQueryIssue('clipId', 'clipId', 'missing clipId'))
      } else {
        validateInspectionReference(value.clipId, 'clipId', 'clipId', issues)
      }
      if ('clearance' in value) {
        const spec = value.clearance
        if (!isRecord(spec) || Object.keys(spec).some(k => !['subjectIds', 'safeInset'].includes(k))
            || !Array.isArray(spec.subjectIds) || !spec.subjectIds.length || spec.subjectIds.length > 128
            || ('safeInset' in spec && (!isFiniteNumber(spec.safeInset) || spec.safeInset < 0 || spec.safeInset >= 0.5))) {
          issues.push(inspectionQueryIssue('clearance', 'clearance', 'Expected 1–128 subjectIds and optional safeInset in [0, 0.5).'))
        } else {
          spec.subjectIds.forEach((id, index) =>
            validateInspectionReference(id, `clearance.subjectIds[${index}]`, 'clearance', issues))
        }
        if (!('baseRevision' in value) || !Array.isArray(value.views) || value.views.length !== 1
            || !isRecord(value.views[0]) || 'view' in value.views[0]
            || ('clipId' in value.views[0] && value.views[0].clipId !== value.clipId)) {
          issues.push(inspectionQueryIssue('clearance', 'clearance', 'Pin baseRevision and supply one saved camera or sequence for the scheduled clip.'))
        }
      }
      if (!('views' in value)) {
        issues.push(inspectionQueryIssue('views', 'views', 'missing views'))
      } else if (!Array.isArray(value.views)) {
        issues.push(
          inspectionQueryIssue('views', 'views', 'expected an array of 1 to 9 cell objects'),
        )
      } else if (value.views.length < 1 || value.views.length > 9) {
        issues.push(
          inspectionQueryIssue('views', 'views', 'expected 1 to 9 cell objects'),
        )
      } else {
        value.views.forEach((entry, index) => {
          const path = `views[${index}]`
          if (!isRecord(entry)) {
            issues.push(
              inspectionQueryIssue(path, 'views', 'expected a cell object'),
            )
            return
          }
          for (const field of Object.keys(entry)) {
            if (!['view', 'cameraId', 'source', 'clipId', 'frame', 'animated'].includes(field)) {
              issues.push(
                inspectionQueryIssue(
                  `${path}.${field}`,
                  field,
                  `unknown cell field "${field}"`,
                ),
              )
            }
          }
          const hasView = 'view' in entry
          const hasCameraId = 'cameraId' in entry
          const hasSequence = 'source' in entry
          if (hasSequence && (!isRecord(entry.source) || entry.source.kind !== 'sequence'
              || Object.keys(entry.source).length !== 1 || !('frame' in entry))) {
            issues.push(inspectionQueryIssue(path, 'views', 'Sequence cells require source {kind: "sequence"} and a frame.'))
          }
          if ([hasView, hasCameraId, hasSequence].filter(Boolean).length !== 1) {
            issues.push(
              inspectionQueryIssue(
                path,
                'views',
                'expected exactly one of view, cameraId or sequence source',
              ),
            )
          }
          if (hasView) {
            if (
              typeof entry.view !== 'string'
              || !['front', 'back', 'left', 'right', 'three-quarter', 'top'].includes(entry.view)
            ) {
              issues.push(
                inspectionQueryIssue(
                  `${path}.view`,
                  'views',
                  'expected a preset view name',
                ),
              )
            }
          }
          if (hasCameraId) {
            validateInspectionReference(
              entry.cameraId,
              `${path}.cameraId`,
              'views',
              issues,
            )
          }
          if ('clipId' in entry) {
            validateInspectionReference(entry.clipId, `${path}.clipId`, 'views', issues)
          }
          if ('frame' in entry) {
            if (
              typeof entry.frame !== 'number'
              || !Number.isSafeInteger(entry.frame)
              || entry.frame < 0
            ) {
              issues.push(
                inspectionQueryIssue(
                  `${path}.frame`,
                  'views',
                  'expected a non-negative safe integer frame',
                ),
              )
            }
          }
          if ('clipId' in entry && !('frame' in entry)) {
            issues.push(
              inspectionQueryIssue(
                `${path}.frame`,
                'views',
                'missing frame for cell clipId',
              ),
            )
          }
          if ('animated' in entry) {
            if (typeof entry.animated !== 'boolean') {
              issues.push(
                inspectionQueryIssue(
                  `${path}.animated`,
                  'views',
                  'expected a boolean animated value',
                ),
              )
            } else if (!hasCameraId) {
              issues.push(
                inspectionQueryIssue(
                  `${path}.animated`,
                  'views',
                  'animated requires cameraId',
                ),
              )
            } else if (entry.animated === true && !('frame' in entry)) {
              issues.push(
                inspectionQueryIssue(
                  `${path}.frame`,
                  'views',
                  'missing frame for animated camera',
                ),
              )
            }
          }
        })
      }
      for (const field of ['width', 'height'] as const) {
        if (field in value) {
          const dimension = value[field]
          if (
            typeof dimension !== 'number'
            || !Number.isSafeInteger(dimension)
            || dimension < 16
            || dimension > 1024
          ) {
            issues.push(
              inspectionQueryIssue(
                field,
                field,
                `expected a safe integer ${field} from 16 to 1024`,
              ),
            )
          }
        }
      }
      if ('columns' in value) {
        if (
          typeof value.columns !== 'number'
          || !Number.isSafeInteger(value.columns)
          || value.columns < 1
          || value.columns > 9
        ) {
          issues.push(
            inspectionQueryIssue(
              'columns',
              'columns',
              'expected an integer columns from 1 to 9',
            ),
          )
        }
      }
      if (
        'projection' in value
        && value.projection !== 'perspective'
        && value.projection !== 'orthographic'
      ) {
        issues.push(
          inspectionQueryIssue(
            'projection',
            'projection',
            "expected projection 'perspective' or 'orthographic'",
          ),
        )
      }
      if ('fovDegrees' in value) {
        const fov = value.fovDegrees
        if (typeof fov !== 'number' || !Number.isFinite(fov) || fov <= 0 || fov >= 180) {
          issues.push(
            inspectionQueryIssue(
              'fovDegrees',
              'fovDegrees',
              'expected a finite fovDegrees > 0 and < 180',
            ),
          )
        }
      }
      if ('cameraMode' in value && value.cameraMode !== 'physical') {
        issues.push(
          inspectionQueryIssue(
            'cameraMode',
            'cameraMode',
            "expected cameraMode 'physical'",
          ),
        )
      }
      if (
        'padding' in value
        && (typeof value.padding !== 'number'
          || !Number.isFinite(value.padding)
          || value.padding < 0
          || value.padding > 10)
      ) {
        issues.push(
          inspectionQueryIssue(
            'padding',
            'padding',
            'expected a finite padding from 0 to 10',
          ),
        )
      }
      if (
        'zoom' in value
        && (typeof value.zoom !== 'number'
          || !Number.isFinite(value.zoom)
          || value.zoom <= 0
          || value.zoom > 1000)
      ) {
        issues.push(
          inspectionQueryIssue(
            'zoom',
            'zoom',
            'expected a finite zoom > 0 and <= 1000',
          ),
        )
      }
      for (const field of ['targetPartIds', 'targetGroupIds'] as const) {
        if (field in value) {
          if (!Array.isArray(value[field])) {
            issues.push(
              inspectionQueryIssue(field, field, `expected an array of id strings for ${field}`),
            )
          } else {
            value[field].forEach((id, index) => {
              validateInspectionReference(id, `${field}[${index}]`, field, issues)
            })
          }
        }
      }
      if ('repeat' in value && typeof value.repeat !== 'boolean') {
        issues.push(inspectionQueryIssue('repeat', 'repeat', 'expected a boolean repeat'))
      }
      if (
        'frameStep' in value
        && (typeof value.frameStep !== 'number'
          || !Number.isSafeInteger(value.frameStep)
          || value.frameStep < 1)
      ) {
        issues.push(
          inspectionQueryIssue('frameStep', 'frameStep', 'expected a positive integer frameStep'),
        )
      }
      if (
        'fps' in value
        && (typeof value.fps !== 'number' || !Number.isFinite(value.fps) || value.fps <= 0)
      ) {
        issues.push(inspectionQueryIssue('fps', 'fps', 'expected a finite positive fps'))
      }
      for (const field of ['startFrame', 'endFrame'] as const) {
        if (field in value) {
          const frame = value[field]
          const valid = field === 'startFrame'
            ? typeof frame === 'number' && Number.isSafeInteger(frame) && frame >= 0
            : typeof frame === 'number' && Number.isSafeInteger(frame) && frame > 0
          if (!valid) {
            issues.push(
              inspectionQueryIssue(
                field,
                field,
                `expected ${field} to be a ${field === 'startFrame' ? 'non-negative' : 'positive'} safe integer`,
              ),
            )
          }
        }
      }
      if (
        'speed' in value
        && (typeof value.speed !== 'number' || !Number.isFinite(value.speed) || value.speed <= 0)
      ) {
        issues.push(inspectionQueryIssue('speed', 'speed', 'expected a finite positive speed'))
      }
      if (
        'direction' in value
        && value.direction !== 'forward'
        && value.direction !== 'reverse'
        && value.direction !== 'bounce'
      ) {
        issues.push(
          inspectionQueryIssue(
            'direction',
            'direction',
            "expected direction 'forward', 'reverse' or 'bounce'",
          ),
        )
      }
      if ('background' in value) {
        const background = value.background
        const valid = background === 'transparent'
          || (Array.isArray(background)
            && background.length === 3
            && background.every(
              (channel) =>
                typeof channel === 'number'
                && Number.isSafeInteger(channel)
                && channel >= 0
                && channel <= 255,
            ))
        if (!valid) {
          issues.push(
            inspectionQueryIssue(
              'background',
              'background',
              "expected 'transparent' or an [r,g,b] integer triple",
            ),
          )
        }
      }
      if (
        'paletteBudget' in value
        && value.paletteBudget !== 'low'
        && value.paletteBudget !== 'high'
      ) {
        issues.push(
          inspectionQueryIssue(
            'paletteBudget',
            'paletteBudget',
            "expected paletteBudget 'low' or 'high'",
          ),
        )
      }
      if ('dither' in value && typeof value.dither !== 'boolean') {
        issues.push(inspectionQueryIssue('dither', 'dither', 'expected a boolean dither'))
      }
      if (
        'alphaPolicy' in value
        && value.alphaPolicy !== 'binary'
        && value.alphaPolicy !== 'composite'
      ) {
        issues.push(
          inspectionQueryIssue(
            'alphaPolicy',
            'alphaPolicy',
            "expected alphaPolicy 'binary' or 'composite'",
          ),
        )
      }
      return issues
    }
    default:
      issues.push(
        inspectionQueryIssue(
          'kind',
          'kind',
          `unknown query kind "${value.kind}"`,
          {
            guidance: 'Use a known query kind from the allowed values.',
            allowedValues: Object.keys(INSPECTION_QUERY_ALLOWED_FIELDS),
            example: JSON.stringify({ kind: 'summary' }),
            reference: modelingReferenceCall({ topic: 'query' }),
          },
        ),
      )
      return issues
  }
}

/** Allowlisted query fields per inspection kind, mirroring the validator. */
export const INSPECTION_QUERY_ALLOWED_FIELDS: Readonly<
  Record<string, readonly string[]>
> = {
  summary: ['kind', 'cursor'],
  groups: ['kind', 'parentGroupId', 'includeDescendants', 'cursor'],
  'clip-track-summary': ['kind', 'clipId', 'cursor'],
  clips: ['kind', 'cursor', 'includeLibraryEligibility'],
  cameras: ['kind', 'cameraId', 'cursor'],
  'camera-keys': ['kind', 'cameraId', 'clipId', 'frame', 'cursor'],
  lighting: ['kind'],
  keys: ['kind', 'clipId', 'nodeId', 'nodeIds', 'channels', 'includeDescendants', 'cursor'],
  'face-paint': ['kind', 'faceId', 'faceRef'],
  'sheet-layout': ['kind', 'textureId'],
  'uv-layout': ['kind', 'textureId', 'cursor'],
  intersections: ['kind', 'nodeIds', 'cursor'],
  'contact-graph': [
    'kind',
    'groupId',
    'partId',
    'includeDescendants',
    'anchorIds',
    'tolerance',
    'nearGap',
    'clipId',
    'frame',
    'cursor',
  ],
  'shared-rig': ['kind', 'cursor'],
  'part-topology': ['kind', 'partId', 'element', 'cursor'],
  parts: ['kind', 'groupId', 'partId', 'includeDescendants', 'fields', 'cursor'],
  faces: ['kind', 'groupId', 'partId', 'includeDescendants', 'fields', 'cursor'],
  'surface-analysis': [
    'kind',
    'groupId',
    'partId',
    'includeDescendants',
    'includeSheetEvidence',
    'cursor',
  ],
  'solid-palette': ['kind', 'groupId', 'partId', 'includeDescendants', 'cursor'],
  'color-consolidation-proposal': [
    'kind',
    'groupId',
    'partId',
    'includeDescendants',
    'maxChannelDelta',
  ],
  changes: ['kind', 'sinceRevision', 'generation', 'cursor'],
  geometry: [
    'kind',
    'groupId',
    'partId',
    'includeDescendants',
    'rankBy',
    'surfaceNodeIds',
    'detailPairs',
    'surfaceTolerance',
    'surfaceAngleToleranceDegrees',
    'cursor',
  ],
  'simplify-job': ['kind', 'action', 'rankSavings', 'targetRatio', 'jobId', 'offset', 'partId', 'groupId', 'includeDescendants'],
  'simplify-preview': [
    'kind',
    'groupId',
    'partId',
    'includeDescendants',
    'batched',
    'cursor',
  ],
  'pack-preview': [
    'kind',
    'groupId',
    'partId',
    'includeDescendants',
    'solidIslandSize',
    'gutter',
    'cursor',
  ],
  'delete-group-preview': ['kind', 'groupId', 'subtree'],
  'socket-fit': [
    'kind',
    'movingRootId',
    'movingSocketId',
    'targetSocketId',
    'rollDegrees',
    'offset',
  ],
  'edit-batch-preflight': ['kind', 'baseRevision', 'commands'],
  'weld-preview': ['kind', 'baseRevision', 'command'],
  'bulk-edit-preview': ['kind', 'scope'],
  'primitive-segments-preview': [
    'kind',
    'groupId',
    'partId',
    'includeDescendants',
    'segments',
    'batched',
    'cursor',
  ],
  'export-budget': ['kind'],
  'viewport-stats': ['kind', 'playbackWindowMs'],
  'node-metadata': ['kind', 'nodeId'],
  spatial: ['kind', 'nodeId', 'includeDescendants'],
  'motion-analysis': [
    'autoPairs',
    'kind',
    'clipId',
    'targetIds',
    'relativeTo',
    'frameRange',
    'pairs',
    'tolerance',
    'clearance',
  ],
  'asset-check': ['kind', 'rootGroupId', 'limits', 'selectedClipIds', 'mode'],
  'skin-authoring': [
    'kind', 'partId', 'groupId', 'includeDescendants', 'clipId', 'frame',
    'profile', 'cursor',
  ],
  'materials': ['kind', 'cursor'],
  instances: ['kind', 'cursor'],
  'relief-pages': ['kind', 'cursor'],
  'saved-poses': ['kind', 'baseRevision'],
  'pose-preview': ['kind', 'baseRevision', 'clipId', 'poseId', 'frame', 'counterparts', 'toPoseId', 'endFrame', 'overwrite'],
  'target-preview': ['kind', 'baseRevision', 'clipId', 'rootId', 'jointId', 'tipId',
    'startFrame', 'endFrame', 'target', 'pole', 'offset', 'aim'],
  'shot-plan': [
    'clearance',
    'kind',
    'baseRevision',
    'clipId',
    'views',
    'width',
    'height',
    'columns',
    'projection',
    'fovDegrees',
    'cameraMode',
    'padding',
    'zoom',
    'targetPartIds',
    'targetGroupIds',
    'repeat',
    'frameStep',
    'fps',
    'startFrame',
    'endFrame',
    'speed',
    'direction',
    'background',
    'paletteBudget',
    'dither',
    'alphaPolicy',
  ],
}

const KNOWN_INSPECTION_FIELD_NAMES: ReadonlySet<string> = new Set([
  ...Object.values(INSPECTION_QUERY_ALLOWED_FIELDS).flat(),
  // Nested validator fields and the one known-safe misspelling whose
  // path may be shown verbatim (`limit` is a known safe spelling).
  'revision',
  'offset',
  'token',
  'start',
  'end',
  'step',
  'name',
  'maxSpanM',
  'maxMeshes',
  'maxSurfaces',
  'limit',
  'partIds',
  'detailId',
  'supportId',
  'destinationId',
  'command',
  'scope',
  'nameFilter',
  'value',
  'pairs',
  'tolerance',
  'clearance',
  'views',
  'view',
  'cameraId',
  'animated',
  'columns',
  'projection',
  'fovDegrees',
  'cameraMode',
  'zoom',
  'targetPartIds',
  'targetGroupIds',
  'width',
  'height',
  'padding',
  'repeat',
  'frameStep',
  'fps',
  'endFrame',
  'speed',
  'direction',
  'background',
  'paletteBudget',
  'dither',
  'alphaPolicy',
])

/** Sanitized rejection explanation safe to surface to MCP callers. */
export interface SanitizedInspectionRejection {
  reason: 'unknown-field' | 'missing-field' | 'invalid-field' | 'invalid-query'
  path: string
  allowedFields: string[]
  guidance: string
  message: string
  /** Optional allowlisted values for a recognized enum/projection field. */
  allowedValues?: string[]
  /** Optional canonical example query (JSON text). */
  example?: string
  /** Optional canonical `get_modeling_reference` call. */
  reference?: string
}

/**
 * Translate the first validator issue into allowlisted path/reason/
 * allowed-fields guidance. Only known-safe field spellings (the
 * allowlist vocabulary plus `limit`) are ever interpolated; unrecognized
 * input keys, values and validator message text are never echoed.
 */
export function explainInspectionQueryRejection(
  issues: readonly InspectionQueryIssue[],
  kind: unknown,
): SanitizedInspectionRejection | null {
  const first = issues[0]
  if (!first) return null
  const allowedFields =
    typeof kind === 'string'
      ? [...(INSPECTION_QUERY_ALLOWED_FIELDS[kind] ?? [])]
      : []
  const segments = first.path
    .split('.')
    .map((segment) => segment.replace(/\[\d+\]$/, ''))
  const allSegmentsKnown = segments.every((segment) =>
    KNOWN_INSPECTION_FIELD_NAMES.has(segment),
  )
  const path = allSegmentsKnown
    ? `query.${first.path}`
    : KNOWN_INSPECTION_FIELD_NAMES.has(first.field)
      ? `query.${first.field}`
      : 'query'
  const unknownKind = typeof kind !== 'string' || allowedFields.length === 0
  const reason: SanitizedInspectionRejection['reason'] = unknownKind
    ? 'invalid-query'
    : segments.some((segment) => !KNOWN_INSPECTION_FIELD_NAMES.has(segment))
      || first.field === 'limit'
      ? 'unknown-field'
      : first.message.startsWith('missing')
        ? 'missing-field'
        : 'invalid-field'

  const projectionFields =
    (kind === 'parts' || kind === 'faces') &&
    (first.path === 'fields' || first.path.startsWith('fields['))
      ? kind === 'parts'
        ? [...PART_INSPECTION_FIELDS]
        : [...FACE_INSPECTION_FIELDS]
      : undefined
  let allowedValues: string[] | undefined = projectionFields
  let example: string | undefined
  let reference: string | undefined
  let baseGuidance: string

  if (projectionFields !== undefined) {
    example = JSON.stringify(
      kind === 'parts'
        ? { kind: 'parts', fields: ['id', 'name'] }
        : { kind: 'faces', fields: ['id', 'baseColor'] },
    )
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance =
      'Projection fields must be unique names from the allowed values; omit fields to return every field.'
  } else if (unknownKind) {
    allowedValues = Object.keys(INSPECTION_QUERY_ALLOWED_FIELDS)
    example = JSON.stringify({ kind: 'summary' })
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance = 'Choose a query kind from allowedValues.'
  } else if (first.field === 'rankBy') {
    allowedValues = [...GEOMETRY_RANK_BY_VALUES]
    example = JSON.stringify({ kind: 'geometry', rankBy: 'triangles' })
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance = 'Choose one of the allowed geometry ranking values.'
  } else if (first.field === 'element') {
    allowedValues = ['vertices', 'edges', 'faces']
    example = JSON.stringify({
      kind: 'part-topology',
      partId: 'part-1',
      element: 'faces',
    })
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance = 'Choose one of the allowed part-topology elements.'
  } else if (reason === 'unknown-field' && first.field === 'limit') {
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance =
      "There is no limit field; page with cursor by reusing the previous page's nextCursor as cursor."
  } else if (reason === 'unknown-field') {
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance =
      'Remove the unknown field and resubmit; per-kind fields are listed in get_modeling_reference topic=query.'
  } else if (reason === 'missing-field') {
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance = 'Supply the missing required field and resubmit.'
  } else if (reason === 'invalid-query') {
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance = 'Use a known query kind from get_modeling_reference topic=query.'
  } else if (path.startsWith('query.cursor')) {
    baseGuidance = 'Reuse a nextCursor returned by an earlier page as cursor.'
  } else {
    reference = modelingReferenceCall({ topic: 'query' })
    baseGuidance = 'Fix the field value and resubmit.'
  }

  let guidance = baseGuidance
  if (allowedValues !== undefined && !unknownKind) {
    guidance += ` Allowed: ${allowedValues.join(', ')}.`
  }
  if (reference !== undefined) {
    guidance += ` Ref: ${reference}.`
  }
  if (
    example !== undefined &&
    guidance.length + example.length + 12 <= 500
  ) {
    guidance += ` Example: ${example}.`
  }
  const message =
    allowedFields.length > 0
      ? `Inspection query rejected (${reason}) at ${path}. Allowed fields: ${allowedFields.join(', ')}. ${guidance}`
      : `Inspection query rejected (${reason}) at ${path}. ${guidance}`
  return {
    reason,
    path,
    allowedFields,
    guidance,
    message,
    ...(allowedValues === undefined ? {} : { allowedValues }),
    ...(example === undefined ? {} : { example }),
    ...(reference === undefined ? {} : { reference }),
  }
}

/**
 * Validate an unknown value and return it as a `SceneInspectionQuery`. Throws
 * an `InspectionQueryValidationError` carrying every invalid-arguments issue.
 */
export function parseInspectionQuery(value: unknown): SceneInspectionQuery {
  const issues = validateInspectionQuery(value)
  if (issues.length > 0) {
    throw new InspectionQueryValidationError(issues)
  }

  return value as SceneInspectionQuery
}
