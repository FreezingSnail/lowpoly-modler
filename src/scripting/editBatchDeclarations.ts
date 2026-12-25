/**
 * Shared declarations for the versioned edit-batch wire contract.
 *
 * This module is the single source for the batch-envelope limits and the
 * command-field metadata of every command (66 migrated in
 * lowpoly-modler-7iz.7 for the representative slice and completed in
 * lowpoly-modler-7iz.8; group pivots, shared rigs and loop closure added
 * in lowpoly-modler-kbu.7; discrete edge, shading, cut and bevel commands
 * added in lowpoly-modler-mgu.2; shared transforms and sibling grouping
 * added in lowpoly-modler-mgu.3; worker-backed Weld added in
 * lowpoly-modler-mgu.4). `src/scripting/editDsl.ts` consumes these
 * declarations for runtime shape validation, and
 * `scripts/generate-edit-batch-schema.mjs` consumes
 * {@link buildGeneratedApplyEditsSchema} to emit the deterministic checked-in
 * MCP `apply_edits` schema: the standalone artifact
 * `src-tauri/crates/modler-mcp/schema/apply-edits.generated.json` and the
 * `apply_edits.inputSchema` spliced into the published tool catalog
 * `src-tauri/crates/modler-mcp/schema/scene-tools.schema.json` that the Rust
 * sidecar embeds at compile time. Purpose-specific parsing (vectors,
 * colours, frames, document checks) stays in `editDsl.ts` and its callers so
 * published issue codes and ordering are preserved; see
 * {@link EDIT_BATCH_RUNTIME_ONLY_RULES} for the rules JSON Schema cannot
 * express.
 *
 * The module is intentionally dependency-free so the generator can transpile
 * and evaluate it without a build step.
 */

/** The only DSL version accepted by the batch validator. */
export const EDIT_DSL_VERSION = 1 as const

/** Maximum number of commands in one batch (and in one transaction chunk). */
export const MAX_BATCH_COMMANDS = 64

/**
 * Maximum number of ordered chunks in one transaction envelope. Each chunk
 * keeps the legacy 64-command bound, so at least two full chunks fit before
 * the aggregate command bound applies.
 */
export const MAX_BATCH_CHUNKS = 4

/** Maximum number of characters in an optional batch label. */
export const MAX_BATCH_LABEL_LENGTH = 120

/** Maximum number of characters in a stable part or face id. */
export const MAX_STABLE_ID_LENGTH = 128

/** Maximum number of Unicode code points in a clip display name. */
export const MAX_CLIP_NAME_LENGTH = 120

/** Accepted local resize factors, inclusive. */
export const MIN_RESIZE_FACTOR = 0.001
export const MAX_RESIZE_FACTOR = 1000

/** RGBA channels are integers in this inclusive range. */
export const MIN_COLOR_CHANNEL = 0
export const MAX_COLOR_CHANNEL = 255

/** Smallest accepted quaternion length; zero-length rotations are invalid. */
export const MIN_QUATERNION_LENGTH = 1e-8

/** Stable ids start alphanumeric and then allow `.`, `_` and `-`. */
export const STABLE_ID_PATTERN_SOURCE = '^[A-Za-z0-9][A-Za-z0-9._-]*$'

/**
 * Shared Rig export namespaces: lowercase ASCII letters, digits and
 * underscores, starting with a letter. Mirrors `SHARED_RIG_NAME_PATTERN`
 * in `src/editor/sharedRig.ts` (kept dependency-free here so the generator
 * can evaluate this module); the schema-generation tests pin the two
 * patterns equal, and runtime validation uses the editor helper.
 */
export const RIG_NAMESPACE_PATTERN_SOURCE = '^[a-z][a-z0-9_]*$'

/** Local axes accepted by `resize-part` (and later `duplicate-part`). */
export const EDIT_AXIS_VALUES = ['x', 'y', 'z'] as const

/** Raster shape kinds accepted by `draw-face-shape`. */
export const DRAW_FACE_SHAPE_KIND_VALUES = [
  'line',
  'rectangle',
  'filled-rectangle',
  'filled-ellipse',
] as const

/** Coordinate spaces for `draw-face-shape` endpoints. */
export const EDIT_COORDINATE_SPACE_VALUES = ['image', 'face'] as const

/**
 * Primitive kinds accepted by `add-part`. Mirrors `PRIMITIVE_KINDS` in
 * `src/editor/primitives.ts` (kept dependency-free here so the generator can
 * evaluate this module); `editBatchSchemaGeneration.test.ts` and
 * `sceneToolsSchema.test.ts` pin the two lists equal.
 */
export const PRIMITIVE_KIND_VALUES = [
  'box',
  'chamfered-box',
  'plane',
  'cylinder',
  'tube',
  'sphere',
  'wedge',
  'pyramid',
  'car-body',
] as const

/**
 * Radial segment presets accepted by `add-part` for the round primitives.
 * Mirrors `ROUND_PRIMITIVE_SEGMENT_VALUES` in `src/editor/primitives.ts`
 * (kept dependency-free here so the generator can evaluate this module);
 * `editBatchSchemaGeneration.test.ts` pins the two lists equal. Omission
 * means 8, the pre-existing default geometry.
 */
export const ROUND_PRIMITIVE_SEGMENT_VALUES = [8, 16, 32] as const

/** The only primitive kinds that accept `segments` on `add-part`. */
export const ROUND_PRIMITIVE_KIND_VALUES = [
  'cylinder',
  'tube',
  'sphere',
] as const

/**
 * Inclusive cut-position range for `cut-face`. Mirrors
 * `CUT_FACE_MIN_FRACTION` / `CUT_FACE_MAX_FRACTION` in
 * `src/editor/cutFace.ts` (kept dependency-free here so the generator can
 * evaluate this module); the schema-generation tests pin the values equal.
 */
export const CUT_FACE_MIN_FRACTION = 0.05
export const CUT_FACE_MAX_FRACTION = 0.95

/**
 * Strip segment counts accepted by `bevel-edge`. Mirrors
 * `BEVEL_SEGMENT_VALUES` in `src/editor/bevelEdge.ts` (kept
 * dependency-free here so the generator can evaluate this module); the
 * schema-generation tests pin the two lists equal.
 */
export const BEVEL_EDGE_SEGMENT_VALUES = [1, 2, 3] as const

/** Inclusive frame bounds: key frames are nonnegative, clip ends positive. */
export const MIN_KEY_FRAME = 0
export const MIN_END_FRAME = 1
export const MAX_FRAME = Number.MAX_SAFE_INTEGER

/**
 * Shared procedural-expansion budgets, established by `linear-array`
 * (lowpoly-modler-1p3.5) for reuse by the radial-array, mirror-group and
 * scatter commands that follow. These cap document growth per command and
 * per batch; they are deliberately larger than the 64-row / 4,000-byte
 * inspection page caps, which bound read responses, not writes.
 *
 * - Steps per command (256): one declarative command replaces hundreds of
 *   repetitive copies while its affected-id list stays bounded (at most
 *   256 new parts and {@link MAX_EXPANSION_FACES_PER_COMMAND} faces). The
 *   80-tile demo row fits with more than 3x headroom.
 * - Faces per command (4,096): a box or grid tile stays far below this;
 *   a high-segment sphere copied 256 times would not, so face-heavy
 *   sources get fewer copies per command.
 * - Generated parts per batch (512) and faces per batch (8,192): exactly
 *   two maximal commands fit, so accumulation across the 64-command
 *   envelope (expansion commands plus ordinary add/duplicate commands,
 *   which count toward the same totals) cannot grow the document without
 *   bound in one undo step.
 * - Work per batch (32,768): generated parts + faces + vertices. This
 *   catches vertex-heavy, face-light copies (many isolated vertices)
 *   that the part and face caps alone would miss. 512 box copies cost
 *   512 * 15 = 7,680 work units, comfortably inside.
 */
export const MAX_EXPANSION_STEPS_PER_COMMAND = 256
export const MAX_EXPANSION_FACES_PER_COMMAND = 4096
export const MAX_GENERATED_PARTS_PER_BATCH = 512
export const MAX_GENERATED_FACES_PER_BATCH = 8192
export const MAX_EXPANSION_WORK_PER_BATCH = 32768

/** Smallest accepted `count` for an expansion command. */
export const MIN_EXPANSION_STEPS = 1

/**
 * Largest accepted absolute `radial-array` sweep, in degrees. Sweeps beyond
 * one full turn are rejected (`invalid-sweep`): the endpoint rule only
 * distinguishes a complete circle (±360, seam-free) from a partial arc
 * (|sweep| < 360, endpoints inclusive), and multi-turn sweeps would revisit
 * the same positions.
 */
export const MAX_RADIAL_SWEEP_DEGREES = 360

/**
 * `scatter-parts` budgets and ranges (lowpoly-modler-1p3.8). Placement is a
 * pure function of the seed and the command shape — a mulberry32 PRNG
 * (integer ops only, see the scatter command description) — so the attempt
 * caps below are the only bound on sampling work, and two executes of the
 * same command against the same document always agree.
 *
 * - Seed (0..4,294,967,295): the full unsigned 32-bit mulberry32 state.
 * - Attempts per copy (100) and per command (4,096): position samples are
 *   drawn until each copy lands outside every exclusion, but never more
 *   often than these caps. Exhausting either cap rejects the whole command
 *   with `scatter-placement-failed` before any copy is created, so an
 *   impossible request (e.g. an exclusion covering the whole bounds)
 *   terminates quickly and publishes nothing.
 * - Exclusions per command (32): bounds the per-sample exclusion test.
 * - Rotation range (±360 degrees): sampled angles stay within one turn;
 *   multi-turn ranges would only revisit equivalent orientations.
 */
export const MAX_SCATTER_SEED = 4294967295
export const MAX_SCATTER_ATTEMPTS_PER_COPY = 100
export const MAX_SCATTER_ATTEMPTS_PER_COMMAND = 4096
export const MAX_SCATTER_EXCLUSIONS_PER_COMMAND = 32
export const MAX_SCATTER_ROTATION_DEGREES = 360

/**
 * `create-arc` hard segment caps (lowpoly-modler-1p3.9). Mirrors
 * `MIN_ARC_SEGMENTS` / `MAX_ARC_SEGMENTS` / `MIN_ARC_TUBE_SEGMENTS` /
 * `MAX_ARC_TUBE_SEGMENTS` / `MAX_ARC_SPAN_DEGREES` in
 * `src/editor/primitives.ts` (kept dependency-free here so the generator
 * can evaluate this module); `createArc.test.ts` pins the two sets equal.
 * These bound one command's topology per axis; the shared expansion
 * budgets still cap the product (faces per command/batch, work).
 */
export const MIN_ARC_SEGMENTS = 1
export const MAX_ARC_SEGMENTS = 256
export const MIN_ARC_TUBE_SEGMENTS = 3
export const MAX_ARC_TUBE_SEGMENTS = 64
export const MAX_ARC_SPAN_DEGREES = 360

/**
 * `lathe-profile` budgets (lowpoly-modler-1p3.10). Mirrors
 * `MIN_LATHE_SEGMENTS` / `MAX_LATHE_SEGMENTS` /
 * `MIN_LATHE_PROFILE_POINTS` / `MAX_LATHE_PROFILE_POINTS` in
 * `src/editor/primitives.ts` (kept dependency-free here so the generator
 * can evaluate this module); `latheProfile.test.ts` pins the two sets
 * equal. `segments` is the angular resolution about +Y; the profile cap
 * bounds the quadratic self-intersection check. The shared expansion
 * budgets still cap the generated face product on top.
 */
export const MIN_LATHE_SEGMENTS = 3
export const MAX_LATHE_SEGMENTS = 256
export const MIN_LATHE_PROFILE_POINTS = 2
export const MAX_LATHE_PROFILE_POINTS = 64

/**
 * `create-shape` superellipsoid budgets (D03). Mirrors
 * `MIN_SUPERELLIPSOID_*` / `MAX_SUPERELLIPSOID_*` in
 * `src/editor/procedural/superellipsoid.ts` (kept dependency-free here so
 * the generator can evaluate this module); `superellipsoid.test.ts` pins
 * the two sets equal. Exponents are the signed-power roundness controls:
 * 1 is a plain ellipsoid, below 1 squares the silhouette off.
 */
export const MIN_SUPERELLIPSOID_EXPONENT = 0.25
export const MAX_SUPERELLIPSOID_EXPONENT = 4
export const MIN_SUPERELLIPSOID_SEGMENTS = 3
export const MAX_SUPERELLIPSOID_SEGMENTS = 32
export const MIN_SUPERELLIPSOID_RINGS = 2
export const MAX_SUPERELLIPSOID_RINGS = 64

/**
 * `create-shape` rounded-box budgets (D05). Mirrors `MIN_CORNER_STEPS` /
 * `MAX_CORNER_STEPS` / `MAX_ROUNDED_LOOP_POINTS` in
 * `src/editor/procedural/cornerShapes.ts` (kept dependency-free here so the
 * generator can evaluate this module); `cornerShapes.test.ts` pins the two
 * sets equal. `cornerSteps` is the arc interval count per rounded corner;
 * the loop cap is the native per-face corner limit the two extrusion caps
 * must fit.
 */
export const MIN_CORNER_STEPS = 1
export const MAX_CORNER_STEPS = 6
export const MAX_ROUNDED_LOOP_POINTS = 32
/** Corner count shared by the D05 rounded-box radii and wedge heights. */
export const CORNER_COUNT = 4

/**
 * `create-shape` axial budgets (D04). Mirrors `MIN_AXIAL_SEGMENTS` /
 * `MAX_AXIAL_SEGMENTS` / `MIN_AXIAL_STEPS` / `MAX_AXIAL_STEPS` in
 * `src/editor/procedural/axialShapes.ts` (kept dependency-free here so the
 * generator can evaluate this module); `axialShapes.test.ts` pins the two
 * sets equal. `segments` is the angular resolution about +Y; `steps` is
 * the arc interval count per curved profile (capsule ends, dome, ogive —
 * frustum sides are straight and take no steps).
 */
export const MIN_AXIAL_SEGMENTS = 3
export const MAX_AXIAL_SEGMENTS = 32
export const MIN_AXIAL_STEPS = 2
export const MAX_AXIAL_STEPS = 24

/**
 * `create-shape` airfoil budgets (D06). Mirrors `MIN_AIRFOIL_SEGMENTS` /
 * `MAX_AIRFOIL_SEGMENTS` in `src/editor/procedural/airfoil.ts` (kept
 * dependency-free here so the generator can evaluate this module);
 * `airfoil.test.ts` pins the two sets equal. `segments` is the chord
 * sampling interval count per surface (4..15); the CCW loop carries
 * `2 * segments` points (at most 30, inside the 32-corner native cap).
 */
export const MIN_AIRFOIL_SEGMENTS = 4
export const MAX_AIRFOIL_SEGMENTS = 15

/**
 * `create-shape` helix budgets (D07). Mirrors `MIN_HELIX_STEPS` /
 * `MAX_HELIX_STEPS` / `MIN_HELIX_SEGMENTS` / `MAX_HELIX_SEGMENTS` /
 * `MIN_HELIX_STEPS_PER_TURN` in `src/editor/procedural/helix.ts` (kept
 * dependency-free here so the generator can evaluate this module);
 * `helix.test.ts` pins the two sets equal. `steps` is the centreline
 * sampling interval count (3..63; the sampled path stays inside the
 * shared 64-point sweep-path cap) with at least four intervals per
 * turn; `segments` is the circular section point count (3..32, the
 * shared sweep-section limits). The flat-union `steps` schema range is
 * therefore 2..63 (axial 2..24 at runtime, helix 3..63).
 */
export const MIN_HELIX_STEPS = 3
export const MAX_HELIX_STEPS = 63
export const MIN_HELIX_SEGMENTS = 3
export const MAX_HELIX_SEGMENTS = 32
export const MIN_HELIX_STEPS_PER_TURN = 4

/**
 * `create-shape` annular-sector budgets (D08). Mirrors
 * `MIN_ANNULAR_SEGMENTS` / `MAX_ANNULAR_SEGMENTS` in
 * `src/editor/procedural/annularSector.ts` (kept dependency-free here
 * so the generator can evaluate this module); `annularSector.test.ts`
 * pins the two sets equal. `segments` is the angular interval count
 * (1..256, each strictly below 180 degrees); the flat-union `segments`
 * schema range is therefore 1..256.
 */
export const MIN_ANNULAR_SEGMENTS = 1
export const MAX_ANNULAR_SEGMENTS = 256

/**
 * `create-shape` annular contour bounds (VUB.3). Mirrors
 * `MIN_ANNULAR_CONTOUR_POINTS` / `MAX_ANNULAR_CONTOUR_POINTS` in
 * `src/editor/procedural/annularSector.ts` (kept dependency-free here
 * so the generator can evaluate this module); `annularSector.test.ts`
 * pins the two sets equal. The maximum is the native 32-corner face cap
 * because partial spans cap each radial end with one contour ngon.
 */
export const MIN_ANNULAR_CONTOUR_POINTS = 3
export const MAX_ANNULAR_CONTOUR_POINTS = 32

/**
 * `create-surface` budgets (S01). Mirrors `MIN_SURFACE_CONTROL_AXIS` /
 * `MAX_SURFACE_CONTROL_AXIS` / `MIN_SURFACE_SEGMENTS` /
 * `MAX_SURFACE_SEGMENTS` / `SURFACE_INTERPOLATION_VALUES` in
 * `src/editor/procedural/controlSurface.ts` (kept dependency-free here so
 * the generator can evaluate this module); `controlSurface.test.ts` pins
 * the two sets equal. `MAX_SURFACE_COORDINATE` mirrors the generated-mesh
 * local coordinate cap the builder enforces.
 */
export const MIN_SURFACE_CONTROL_AXIS = 2
export const MAX_SURFACE_CONTROL_AXIS = 32
export const MIN_SURFACE_SEGMENTS = 1
export const MAX_SURFACE_SEGMENTS = 256
export const MAX_SURFACE_COORDINATE = 1_000_000
/** Interpolation modes accepted by `create-surface` (design S01). */
export const SURFACE_INTERPOLATION_VALUES = ['linear', 'catmull-rom'] as const

/** Shape variants accepted by `create-shape` (the strict discriminator). */
export const CREATE_SHAPE_VALUES = ['superellipsoid', 'rounded-box', 'corner-wedge', 'capsule', 'dome', 'ogive', 'frustum', 'airfoil', 'helix', 'annular-sector'] as const

/**
 * `sweep-profile` budgets (lowpoly-modler-1p3.11). Mirrors
 * `MIN_SWEEP_PATH_POINTS` / `MAX_SWEEP_PATH_POINTS` /
 * `MIN_SWEEP_SECTION_POINTS` / `MAX_SWEEP_SECTION_POINTS` /
 * `MAX_SWEEP_BEND_DEGREES` in `src/editor/primitives.ts` (kept
 * dependency-free here so the generator can evaluate this module);
 * `sweepProfile.test.ts` pins the two sets equal. The published path
 * schema allows 2 points minimum because open paths are legal with 2;
 * closed paths require 3 at runtime. `MAX_SWEEP_BEND_DEGREES` is the
 * largest legal direction change at a path point. The shared expansion
 * budgets still cap the generated face product on top.
 */
export const MIN_SWEEP_PATH_POINTS = 2
export const MAX_SWEEP_PATH_POINTS = 64
export const MIN_SWEEP_SECTION_POINTS = 3
export const MAX_SWEEP_SECTION_POINTS = 32
export const MAX_SWEEP_BEND_DEGREES = 175

/**
 * `sweep-profile` spline path sampling (S04). Mirrors
 * `MIN_SPLINE_SWEEP_STEPS` / `MAX_SPLINE_SWEEP_STEPS` /
 * `SWEEP_PATH_INTERPOLATION_VALUES` in
 * `src/editor/procedural/splineSweep.ts` (kept dependency-free here so
 * the generator can evaluate this module); `splineSweep.test.ts` pins
 * the two sets equal. `steps` counts arc-spaced intervals, so the
 * resampled path has steps+1 points and the 63 cap keeps it inside the
 * shared 64-point sweep-path cap.
 */
export const MIN_SPLINE_SWEEP_STEPS = 1
export const MAX_SPLINE_SWEEP_STEPS = 63
/** Path interpolation modes accepted by `sweep-profile` (design S04). */
export const SWEEP_PATH_INTERPOLATION_VALUES = ['catmull-rom'] as const

/**
 * `animate-rotation` budgets (lowpoly-modler-1p3.15). The command bakes a
 * signed procedural spin about one local axis into ordinary pose keys:
 *
 * - Step cap (90 degrees): quaternion interpolation takes the shortest arc,
 *   so consecutive baked keys must stay well under 180 degrees apart or a
 *   turn larger than half a revolution between two keys would interpolate
 *   backwards and the spin direction would flip. 90 degrees keeps a 2x
 *   margin under that limit while producing quarter-turn samples.
 * - Key cap (2048 keys, endpoints included): required steps are
 *   `ceil(|360 * turns| / MAX_ROTATION_STEP_DEGREES)`, so the generated key
 *   count is steps + 1; a range with fewer frames than steps rejects
 *   instead of merging samples.
 * - Turns cap (512): an outer shape bound tied to the caps above
 *   (512 turns would need 2048 steps / 2049 keys), so the planner's exact
 *   key-count check is what rejects the extreme end of the accepted shape
 *   range with `animate-rotation-key-cap`.
 */
export const MAX_ROTATION_STEP_DEGREES = 90
export const MAX_ANIMATE_ROTATION_KEYS = 2048
export const MAX_ANIMATE_ROTATION_TURNS = 512

/** Conflict policies accepted by `animate-rotation`'s optional `onConflict`. */
export const ANIMATE_ROTATION_CONFLICT_VALUES = ['reject', 'overwrite'] as const

/**
 * `animate-orbit` / `animate-oscillate` / `animate-pulse` budgets
 * (lowpoly-modler-1p3.16). The three commands share one multi-target baking
 * core with `animate-rotation`: per-target phase `phaseCycles +
 * i * staggerCycles` (cycles, not degrees), exact start/end keys, and the
 * same round-step frame sampling `start + round(k * range / steps)`.
 *
 * - Samples per cycle (16): `animate-oscillate` and `animate-pulse` trace a
 *   sine, which the sampler interpolates linearly between baked keys. At 16
 *   samples per cycle the worst linear-interpolation error is about
 *   `1 - cos(pi / 16)` ≈ 1.9% of the amplitude — visually smooth while
 *   keeping key counts at `ceil(|cycles| * 16) + 1` per target. Steps are
 *   therefore `ceil(|cycles| * SAMPLES_PER_CYCLE)`; phases never change the
 *   step count. `animate-orbit` reuses the rotation baker's 90-degree step
 *   cap (`ceil(|360 * cycles| / 90)` steps) because its rotation channel
 *   takes the shortest arc exactly like a spin.
 * - Per-target key cap (2048, endpoints included): the same budget as
 *   `animate-rotation`, enforced on the generated count before any track is
 *   written. A range with fewer frames than required steps rejects with the
 *   command's range-too-short code instead of merging samples.
 * - Per-command total key cap (8192 across all targets): a 64-target command
 *   at the per-target cap would otherwise bake 131,072 keys in one undo
 *   step; the total is preflighted (`animate-total-key-cap`) before any
 *   track is written, so a rejection leaves every target untouched.
 * - Target cap (64 node ids): bounds one command's wire size and work.
 * - Cycles shape bound: orbit allows ±512 (mirroring the ±512 turns bound;
 *   the exact key caps reject the extreme end at apply time), while
 *   oscillate/pulse allow ±128 (128 cycles would need 2049 keys, just over
 *   the per-target cap, which the planner then rejects exactly).
 */
export const SAMPLES_PER_CYCLE = 16
export const MAX_ANIMATE_MOTION_KEYS = 2048
export const MAX_ANIMATE_KEYS_PER_COMMAND = 8192
export const MAX_ANIMATE_TARGET_NODES = 64
export const MAX_ANIMATE_ORBIT_CYCLES = 512
export const MAX_ANIMATE_OSCILLATE_CYCLES = 128

/** Conflict policies accepted by the `animate-*` motion commands' optional `onConflict`. */
export const ANIMATE_MOTION_CONFLICT_VALUES = ['reject', 'overwrite'] as const

/**
 * `recolor-faces` selector caps (lowpoly-modler-1p3.12). The explicit
 * `faceIds` list cap bounds one selector's wire size; the matched cap
 * bounds how many faces one command may recolor after resolution
 * (explicit or scoped), preflighted before any face is painted. Both
 * are 4,096 so a maximal explicit list can match the cap exactly.
 */
export const MAX_FACE_SELECTOR_IDS = 4096
export const MAX_RECOLORED_FACES_PER_COMMAND = 4096

/**
 * `paint-gradient` / `paint-stripes` palette caps (lowpoly-modler-1p3.13).
 * A gradient needs at least two stops; a stripe palette at least two
 * colours. Both lists cap at 32 entries so one command's wire size stays
 * small while still covering stepped ramps and multi-colour cycles. The
 * matched-face cap is the shared `MAX_RECOLORED_FACES_PER_COMMAND`.
 */
/**
 * `move-vertices` selection cap (lowpoly-modler-e9n.1). One command moves at
 * most 256 distinct vertices of a single part by one shared part-local delta,
 * so one command's wire size and affected-id list stay bounded while a
 * windshield pair or a whole cap ring fits comfortably.
 */
export const MAX_MOVE_VERTICES = 256

/**
 * `replace-camera-keys` explicit key-batch cap (FL8.15). One command replaces
 * an inclusive frame range with 1-256 full camera pose keys in ascending or
 * any order (the editor sorts and rejects duplicates). Independent of any
 * camera motion preset or generator.
 */
export const MAX_CAMERA_KEYS_PER_COMMAND = 256

/** Coordinate space of authored camera key pose fields (FL8.15). */
export const CAMERA_KEY_COORDINATE_SPACE_VALUES = ['world', 'binding'] as const

/**
 * `align-parts` member cap (lowpoly-modler-e9n.4). One command aligns 2-64
 * distinct parts (anchor included) on one world axis, bounding the wire
 * size and the affected-id list while fitting whole rigs (four wheels,
 * window rows) comfortably.
 */
export const MAX_ALIGN_PARTS = 64

/**
 * `loft-profile` budgets (lowpoly-modler-e9n.6). Mirrors
 * `MIN_LOFT_STATIONS` / `MAX_LOFT_STATIONS` / `MIN_LOFT_POINTS` /
 * `MAX_LOFT_POINTS` in `src/editor/primitives.ts` (kept dependency-free
 * here so the generator can evaluate this module); `loftProfile.test.ts`
 * pins the two sets equal. The shared expansion budgets still cap the
 * generated face product per batch on top (one maximal loft is 994
 * faces, so the per-command cap is unreachable; batch caps still apply).
 */
export const MIN_LOFT_STATIONS = 2
export const MAX_LOFT_STATIONS = 32
export const MIN_LOFT_POINTS = 3
export const MAX_LOFT_POINTS = 32

/**
 * `loft-profile` parametric budgets (S02). Mirrors
 * `MIN_PARAMETRIC_LOFT_SEGMENTS` / `MAX_PARAMETRIC_LOFT_SEGMENTS` /
 * `MIN_PARAMETRIC_LOFT_EXPONENT` / `MAX_PARAMETRIC_LOFT_EXPONENT` /
 * `PARAMETRIC_LOFT_INTERPOLATION_VALUES` /
 * `PARAMETRIC_LOFT_AXIS_VALUES` in
 * `src/editor/procedural/parametricLoft.ts` (kept dependency-free here
 * so the generator can evaluate this module); `parametricLoft.test.ts`
 * pins the two sets equal. Authored parametric stations reuse the
 * 2-32 station bound above; sampled rings exist only through
 * `subdivisions` (total axial intervals 1-256, design B), so the legacy
 * explicit-station cap is never raised. The axis enum reuses
 * `EDIT_AXIS_VALUES`.
 */
export const PARAMETRIC_LOFT_PROFILE_MODE_VALUES = ['parametric'] as const
export const PARAMETRIC_SECTION_SHAPE_VALUES = ['ellipse', 'superellipse'] as const
export const PARAMETRIC_LOFT_INTERPOLATION_VALUES = [
  'linear',
  'smooth',
  'catmull-rom',
  'bezier',
] as const
export const MIN_PARAMETRIC_LOFT_SEGMENTS = 3
export const MAX_PARAMETRIC_LOFT_SEGMENTS = 32
export const MIN_PARAMETRIC_LOFT_EXPONENT = 0.25
export const MAX_PARAMETRIC_LOFT_EXPONENT = 4
/** Total sampled axial intervals across all station gaps (design B). */
export const MAX_PARAMETRIC_LOFT_INTERVALS = 256

/**
 * `loft-profile` outline budgets (S03). Mirrors
 * `OUTLINE_LOFT_PROFILE_MODE` / `OUTLINE_LOFT_INTERPOLATION_VALUES` /
 * `MIN_OUTLINE_LOFT_SEGMENTS` / `MAX_OUTLINE_LOFT_SEGMENTS` /
 * `LOFT_CAP_TYPE_VALUES` / `MIN_ROUND_CAP_STEPS` / `MAX_ROUND_CAP_STEPS`
 * in `src/editor/procedural/loftEnds.ts` (kept dependency-free here so
 * the generator can evaluate this module); `loftEnds.test.ts` pins the
 * two sets equal. Outline stations reuse the 2-32 station bound and
 * the 1-256 total-interval bound above.
 */
export const OUTLINE_LOFT_PROFILE_MODE_VALUES = ['outline'] as const
export const OUTLINE_LOFT_INTERPOLATION_VALUES = [
  'linear',
  'smooth',
  'catmull-rom',
] as const
export const MIN_OUTLINE_LOFT_SEGMENTS = 3
export const MAX_OUTLINE_LOFT_SEGMENTS = 32
export const LOFT_CAP_TYPE_VALUES = ['flat', 'open', 'round', 'point'] as const
export const MIN_ROUND_CAP_STEPS = 2
export const MAX_ROUND_CAP_STEPS = 8

/**
 * `add-mesh` budgets (G02/G03, design section B). Mirrors
 * `MAX_GENERATED_MESH_VERTICES` / `MAX_GENERATED_MESH_FACES` /
 * `MAX_GENERATED_MESH_CORNERS` / `MAX_GENERATED_MESH_COORDINATE` /
 * `MIN_GENERATED_MESH_FACE_CORNERS` / `MAX_GENERATED_MESH_FACE_CORNERS` in
 * `src/editor/generatedMesh.ts` (kept dependency-free here so the generator
 * can evaluate this module); `addMesh.test.ts` pins the two sets equal.
 * Each face is one ordered simple planar loop of 3-32 corners stored as a
 * single native face; the mesh corner cap bounds a mesh before the shared
 * expansion budgets apply on top.
 */
export const MAX_MESH_VERTICES = 8192
export const MAX_MESH_FACES = 4096
export const MAX_MESH_CORNERS = 16384
export const MAX_MESH_COORDINATE = 1_000_000
export const MIN_MESH_FACE_INDICES = 3
export const MAX_MESH_FACE_INDICES = 32

/**
 * `create-paint-sheet` size caps (lowpoly-modler-1fa.1). One sheet is at
 * most 4096×4096 and 8,388,608 pixels (32 MiB RGBA), checked in the
 * validator before any allocation.
 */
export const MAX_SHEET_DIMENSION = 4096
export const MAX_SHEET_PIXELS = 8388608

/**
 * `project-uv` selection cap (lowpoly-modler-1fa.2). One command
 * reprojects at most 256 distinct faces of one part into a shared UV
 * rectangle, bounding the wire size and affected-id list.
 */
export const MAX_PROJECT_FACES = 256

/**
 * `transform-uv` scale cap (lowpoly-modler-1fa.3). Per-axis scale factors
 * must lie in (0, 1000]; the bound keeps transformed UVs from overflowing
 * finite arithmetic on extreme sheets while leaving ample numeric range.
 */
export const MAX_TRANSFORM_UV_SCALE = 1000

export const MIN_GRADIENT_STOPS = 2
export const MAX_GRADIENT_STOPS = 32

/** Ordered shapes in one `draw-face-shapes` command (P01). */
export const MAX_DRAW_FACE_SHAPES = 256
/**
 * Candidate texel-visit budget for one `draw-face-shapes` command (P01,
 * design P): exact kernel visit counts (outline points / clipped filled
 * rect texels, overdraw included) are preflighted before any painting.
 */
export const MAX_DRAW_FACE_SHAPE_TEXEL_VISITS = 1_048_576

/**
 * Bounded relief edits (7t3.8): one `generate-height-from-paint` scope or
 * one `draw-height-shape` may touch at most this many texels (seeded
 * texels for generation, candidate visits for shapes). Mirrors the
 * 1 MiTexel draw budget above so an oversized request rejects with
 * `relief-edit-too-large` before publication instead of allocating or
 * partially applying. Raw PNG transfer stays out of this increment.
 */
export const MAX_RELIEF_TEXELS_PER_COMMAND = 1_048_576

/** Normal-map strength bounds shared by every relief command (7t3.8). */
export const MIN_RELIEF_STRENGTH = 0
export const MAX_RELIEF_STRENGTH = 4

/** Height grayscale value bounds for `draw-height-shape` (7t3.8). */
export const MIN_HEIGHT_VALUE = 0
export const MAX_HEIGHT_VALUE = 255

/** Scopes accepted by `generate-height-from-paint` (7t3.8). */
export const HEIGHT_SEED_SCOPE_VALUES = ['page', 'face', 'rect'] as const

/** Pattern kinds accepted by `paint-pattern` (P02 first pattern). */
export const PAINT_PATTERN_VALUES = ['window-grid', 'vent', 'grille', 'hazard-bands', 'dotted-lights'] as const

/** Slat axes accepted by the vent/grille patterns (P04). */
export const PAINT_SLAT_AXIS_VALUES = ['horizontal', 'vertical'] as const

/** Most mapped faces one `paint-pattern` command may resolve (P02). */
export const MAX_PAINT_PATTERN_FACES = 64
/** Largest window-grid axis (columns/rows) one pattern may declare (P02). */
export const MAX_PAINT_PATTERN_GRID_AXIS = 64

/** Largest texel pitch one `industrial-panels` command may declare (P03). */
export const MAX_INDUSTRIAL_PANEL_PITCH = 1024
export const MIN_STRIPE_COLORS = 2
export const MAX_STRIPE_COLORS = 32

/** Orientation signs accepted by a face selector's `orientation` criterion. */
export const FACE_ORIENTATION_SIGN_VALUES = ['positive', 'negative'] as const

/** Name-filter kinds accepted by a bounded bulk part scope (aff.4). */
export const BULK_NAME_FILTER_KINDS = ['exact', 'prefix', 'suffix', 'contains'] as const

/** Largest number of parts one bulk edit may match. */
export const MAX_BULK_EDIT_PARTS = 256

/** Largest number of matched ids echoed per list by a bulk preview. */
export const MAX_BULK_EDIT_PREVIEW_IDS = 64

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER

/** Field schema kinds shared by runtime metadata and JSON Schema output. */
export type EditFieldSchemaKind =
  | 'stableId'
  | 'referenceId'
  | 'clipName'
  | 'vec3'
  | 'cameraShift'
  | 'cameraKeyList'
  | 'propertyValue'
  | 'propertyKeyList'
  | 'vec3Box'
  | 'vec3BoxList'
  | 'latheProfilePointList'
  | 'sweepPathPointList'
  | 'sweepSectionPointList'
  | 'faceSelector'
  | 'partScope'
  | 'faceRef'
  | 'gradientStopList'
  | 'paletteMappingList'
  | 'paletteSelector'
  | 'repeatNodeIds'
  | 'colorList'
  | 'scalarRange'
  | 'positiveScale'
  | 'quaternion'
  | 'poseRotation'
  | 'color'
  | 'srgbTriple'
  | 'imagePoint'
  | 'facePoint'
  | 'drawShapeList'
  | 'instancePlacementList'
  | 'faceIdList'
  | 'rigNamespace'
  | 'vertexIdPair'
  | 'vertexIdList'
  | 'bridgeLoopIdList'
  | 'alignPartIdList'
  | 'partDimensions'
  | 'projectFaceIdList'
  | 'uvRect'
  | 'uvPoint'
  | 'uvScale'
  | 'uvOffset'
  | 'sheetRegionList'
  | 'loftStationList'
  | 'loftSubdivisions'
  | 'loftCap'
  | 'meshVertexList'
  | 'meshFaceList'
  | 'cornerRadiusList'
  | 'cornerHeightList'
  | 'annularContourPointList'
  | 'taperProfileList'
  | 'taperRegion'
  | 'surfaceControlGrid'
  | 'referenceIdList'
  | 'timeRemapOperation'
  | 'timeRemapScope'
  | 'timeRemapLaneIdList'
  | 'enum'
  | 'const'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'nullableReferenceId'
  | 'nullableExtrasRecord'
  | 'nullableBoolean'
  | 'nullableLinearTriple'
  | 'nullableAlphaMode'
  | 'nullableAlphaCutoff'
  | 'nullableUnitScalar'
  | 'nullableEmissiveStrength'
  | 'nullableBackground'
  | 'nullableAmbientLight'
  | 'nullableDirectionalLight'
  | 'nullablePointLightList'
  | 'nullableGrain'
  | 'nullableDirectionSpace'
  | 'nullableOrderedFog'
  | 'nullableLocalFogVolumes'
  | 'nullableCinematicTone'
  | 'nullableSeededParticles'
  | 'nullableContactAO'
  | 'assetOrigin'
  | 'skinRowList'
  | 'jsonRecord'

/** One command field: name, presence, schema kind and kind-specific bounds. */
export interface EditFieldDeclaration {
  readonly name: string
  readonly required: boolean
  readonly kind: EditFieldSchemaKind
  /** Allowed values for `enum` fields (strings, or numbers for presets). */
  readonly values?: readonly (string | number)[]
  /** Fixed value for `const` fields (command `type`, variant `space`). */
  readonly constValue?: string | number
  /** Inclusive numeric bounds for `number` / `integer` fields. */
  readonly minimum?: number
  readonly maximum?: number
  /** Optional prose carried into the published JSON Schema fragment. */
  readonly description?: string
}

/** One `draw-face-shape` coordinate-space variant. */
export interface EditCommandVariantDeclaration {
  readonly description: string
  /** Fixed `space` value of this variant. */
  readonly spaceConst: string
  /** Whether `space` must be present explicitly in this variant. */
  readonly spaceRequired: boolean
  /** Endpoint schema kind (`imagePoint` or `facePoint`). */
  readonly pointKind: 'imagePoint' | 'facePoint'
}

/** Structural metadata for one command in the generated schema. */
export interface EditCommandDeclaration {
  readonly type: string
  /** Key of this command's schema under `$defs`, e.g. `resizePart`. */
  readonly schemaName: string
  readonly fields: readonly EditFieldDeclaration[]
  /** Groups of which at least one field must be present (`anyOf`). */
  readonly atLeastOneOf?: readonly (readonly string[])[]
  /** Optional prose carried into the published JSON Schema fragment. */
  readonly description?: string
  /** Present only for variant commands such as `draw-face-shape`. */
  readonly variants?: readonly EditCommandVariantDeclaration[]
}

/** Batch-envelope metadata shared by the validator and the generator. */
export const EDIT_BATCH_ENVELOPE_DECLARATION = {
  fields: [
    'dslVersion',
    'baseRevision',
    'label',
    'includeCompactResult',
    'previewDigest',
    'commands',
  ] as const,
  /**
   * Transaction envelope fields. A transaction carries one base revision and
   * ordered chunks instead of a single `commands` list; preview digests stay
   * a single-batch feature because the preview tool only previews one batch.
   */
  transactionFields: [
    'dslVersion',
    'baseRevision',
    'label',
    'includeCompactResult',
    'chunks',
  ] as const,
  required: ['dslVersion', 'baseRevision'] as const,
  dslVersion: EDIT_DSL_VERSION,
  minCommands: 1,
  maxCommands: MAX_BATCH_COMMANDS,
  minChunks: 1,
  maxChunks: MAX_BATCH_CHUNKS,
  maxLabelLength: MAX_BATCH_LABEL_LENGTH,
} as const

/** `resize-part`: required stable id, axis enum and bounded factor. */
export const RESIZE_PART_DECLARATION: EditCommandDeclaration = {
  type: 'resize-part',
  schemaName: 'resizePart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'resize-part' },
    { name: 'partId', required: true, kind: 'stableId' },
    { name: 'axis', required: true, kind: 'enum', values: EDIT_AXIS_VALUES },
    {
      name: 'factor',
      required: true,
      kind: 'number',
      minimum: MIN_RESIZE_FACTOR,
      maximum: MAX_RESIZE_FACTOR,
    },
  ],
}

/** `transform-part`: stable id plus at least one transform field. */
export const TRANSFORM_PART_DECLARATION: EditCommandDeclaration = {
  type: 'transform-part',
  schemaName: 'transformPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'transform-part' },
    { name: 'partId', required: true, kind: 'stableId' },
    { name: 'position', required: false, kind: 'vec3' },
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
  ],
  atLeastOneOf: [['position'], ['rotation'], ['scale']],
}

/**
 * Shared `faceRef` field declaration for the mutually exclusive face
 * target on `fill-face` / `make-face-paintable` (N02) and
 * `draw-face-shape` (N03).
 */
const FACE_REF_FIELD: EditFieldDeclaration = {
  name: 'faceRef',
  required: false,
  kind: 'faceRef',
  description:
    'Semantic primitive face reference {partId, name}, mutually exclusive with faceId: exactly one of faceId/faceRef must be supplied (invalid-face-reference when both). The name resolves by exact generated suffix membership on the named part at command time.',
}

/**
 * `draw-face-shape`: one command expressed as two coordinate-space variants.
 * `fields` is the union field list in canonical order; each variant pins the
 * endpoint schema and the `space` value (image-space is the default, so its
 * `space` may be omitted, while face-space must spell `space: "face"`).
 */
export const DRAW_FACE_SHAPE_DECLARATION: EditCommandDeclaration = {
  type: 'draw-face-shape',
  schemaName: 'drawFaceShape',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'draw-face-shape' },
    { name: 'faceId', required: false, kind: 'referenceId' },
    FACE_REF_FIELD,
    {
      name: 'kind',
      required: true,
      kind: 'enum',
      values: DRAW_FACE_SHAPE_KIND_VALUES,
    },
    { name: 'start', required: true, kind: 'imagePoint' },
    { name: 'end', required: true, kind: 'imagePoint' },
    { name: 'color', required: true, kind: 'color' },
    {
      name: 'space',
      required: false,
      kind: 'enum',
      values: EDIT_COORDINATE_SPACE_VALUES,
    },
  ],
  variants: [
    {
      description:
        'Image-space endpoints: nonnegative safe-integer texel indices inside the mapped texture. space defaults to and may be image. Filled shapes clip to the face UV coverage and paint window.',
      spaceConst: 'image',
      spaceRequired: false,
      pointKind: 'imagePoint',
    },
    {
      description:
        'Face-space endpoints: finite coordinates in the inclusive 0..1 range. Filled shapes clip to the face UV coverage and paint window.',
      spaceConst: 'face',
      spaceRequired: true,
      pointKind: 'facePoint',
    },
  ],
  atLeastOneOf: [['faceId'], ['faceRef']],
}

/**
 * `draw-face-shapes` (P01): one face target plus 1..256 ordered existing
 * draw primitives (each its own kind/start/end/color/space, image space
 * by default), painted in order with the shared clipping rasterizer.
 * The whole command preflights (count at validation; endpoints and the
 * candidate-texel budget at planning) before any texel is written, so a
 * failing shape discards every shape in the command.
 */
export const DRAW_FACE_SHAPES_DECLARATION: EditCommandDeclaration = {
  type: 'draw-face-shapes',
  schemaName: 'drawFaceShapes',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'draw-face-shapes' },
    { name: 'faceId', required: false, kind: 'referenceId' },
    FACE_REF_FIELD,
    {
      name: 'shapes',
      required: true,
      kind: 'drawShapeList',
      description:
        'Ordered draw primitives painted in sequence clipped to the face coverage and paint window. Later shapes overdraw earlier ones. At most 256 shapes; combined candidate texel visits are budgeted (paint-cost-exceeded) before painting.',
    },
  ],
  atLeastOneOf: [['faceId'], ['faceRef']],
}

/**
 * `generate-height-from-paint` (7t3.8): seed a page's editable height
 * layer from its existing colour paint (deterministic luminance, shared
 * with the Paint UI). `scope` is the whole `page`, one mapped `face`
 * (by exact stored `faceId`), or an integer texel `rect`; `invert`
 * flips the seeded values. Optional `strength` (finite 0-4) replaces
 * the carried/default strength after seeding. The seeded scope is
 * bounded by {@link MAX_RELIEF_TEXELS_PER_COMMAND}.
 */
export const GENERATE_HEIGHT_FROM_PAINT_DECLARATION: EditCommandDeclaration = {
  type: 'generate-height-from-paint',
  schemaName: 'generateHeightFromPaint',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'generate-height-from-paint',
    },
    {
      name: 'textureId',
      required: true,
      kind: 'referenceId',
      description:
        'Exact stored paint page id (see the relief-pages inspection query). Must name an existing texture; a page mapped to a locked/hidden part rejects with part-locked.',
    },
    {
      name: 'scope',
      required: true,
      kind: 'enum',
      values: HEIGHT_SEED_SCOPE_VALUES,
      description:
        'page: seed every texel of the page. face: seed only the UV coverage of faceId (required, rect forbidden). rect: seed only the integer texel rect (required, rect clipped to the page; faceId forbidden).',
    },
    {
      name: 'faceId',
      required: false,
      kind: 'referenceId',
      description:
        'Exact stored face id for scope "face"; must already use this texture. Forbidden for other scopes.',
    },
    {
      name: 'rect',
      required: false,
      kind: 'uvRect',
      description:
        'Integer texel rect {x,y,width,height} for scope "rect"; clipped to the page at planning. Forbidden for other scopes.',
    },
    {
      name: 'invert',
      required: false,
      kind: 'boolean',
      description:
        'Seed 255-luminance instead of luminance. Defaults to false.',
    },
    {
      name: 'strength',
      required: false,
      kind: 'number',
      minimum: MIN_RELIEF_STRENGTH,
      maximum: MAX_RELIEF_STRENGTH,
      description:
        'Optional relief strength applied after seeding: finite, 0 through 4 inclusive. Omitted keeps the previous layer strength (or the default 1 for a new layer).',
    },
  ],
  description:
    'Seeds editable grayscale height from the page colour paint (Rec. 601 luminance, alpha-0 texels keep their previous height). Outside the scope existing height is retained; a prior imported PNG normal map is replaced entirely (outside scope becomes neutral). No raw PNG is transferred. Scopes over the per-command texel bound reject with relief-edit-too-large before anything is published. One undo step.',
}

/**
 * `draw-height-shape` (7t3.8): rasterize one height shape (the height
 * analogue of `draw-face-shape`) into a mapped face's height layer.
 * When the page has no surface layer yet a neutral height layer is
 * created first; a page carrying an imported PNG normal map rejects
 * (remove it or generate from paint first). Candidate texel visits are
 * bounded by {@link MAX_RELIEF_TEXELS_PER_COMMAND}.
 */
export const DRAW_HEIGHT_SHAPE_DECLARATION: EditCommandDeclaration = {
  type: 'draw-height-shape',
  schemaName: 'drawHeightShape',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'draw-height-shape',
    },
    { name: 'faceId', required: false, kind: 'referenceId' },
    FACE_REF_FIELD,
    {
      name: 'kind',
      required: true,
      kind: 'enum',
      values: DRAW_FACE_SHAPE_KIND_VALUES,
    },
    { name: 'start', required: true, kind: 'imagePoint' },
    { name: 'end', required: true, kind: 'imagePoint' },
    {
      name: 'value',
      required: true,
      kind: 'integer',
      minimum: MIN_HEIGHT_VALUE,
      maximum: MAX_HEIGHT_VALUE,
      description:
        'Grayscale height written to every painted texel: integer 0-255 (128 is neutral/flat).',
    },
    {
      name: 'space',
      required: false,
      kind: 'enum',
      values: EDIT_COORDINATE_SPACE_VALUES,
    },
  ],
  variants: [
    {
      description:
        'Image-space endpoints: nonnegative safe-integer texel indices inside the mapped texture. space defaults to and may be image. Shapes clip to the face UV coverage and height layer; candidate visits over the relief bound reject with relief-edit-too-large.',
      spaceConst: 'image',
      spaceRequired: false,
      pointKind: 'imagePoint',
    },
    {
      description:
        'Face-space endpoints: finite coordinates in the inclusive 0..1 range. Shapes clip to the face UV coverage and height layer; candidate visits over the relief bound reject with relief-edit-too-large.',
      spaceConst: 'face',
      spaceRequired: true,
      pointKind: 'facePoint',
    },
  ],
  atLeastOneOf: [['faceId'], ['faceRef']],
  description:
    'Paints one bounded grayscale height shape on a mapped face. A page with no surface layer gains a neutral height layer; a page with an imported PNG normal map rejects with missing-relief guidance. Colour texels are untouched. One undo step.',
}

/** `set-relief-strength` (7t3.8): finite 0-4 strength on one page layer. */
export const SET_RELIEF_STRENGTH_DECLARATION: EditCommandDeclaration = {
  type: 'set-relief-strength',
  schemaName: 'setReliefStrength',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'set-relief-strength',
    },
    {
      name: 'textureId',
      required: true,
      kind: 'referenceId',
      description:
        'Exact stored paint page id carrying a surface (relief) layer.',
    },
    {
      name: 'strength',
      required: true,
      kind: 'number',
      minimum: MIN_RELIEF_STRENGTH,
      maximum: MAX_RELIEF_STRENGTH,
      description:
        'Finite relief strength, 0 through 4 inclusive. Zero flattens lighting without erasing the source; non-finite or out-of-range values reject with invalid-relief-strength.',
    },
  ],
  description:
    'Sets the relief strength of one paint page without touching its source bytes (strength is applied once at lighting/export). A page with no surface layer rejects with missing-relief; a page shared with a locked/hidden part rejects with part-locked. One undo step.',
}

/** `set-relief-enabled` (7t3.8): enable/disable one page layer. */
export const SET_RELIEF_ENABLED_DECLARATION: EditCommandDeclaration = {
  type: 'set-relief-enabled',
  schemaName: 'setReliefEnabled',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'set-relief-enabled',
    },
    {
      name: 'textureId',
      required: true,
      kind: 'referenceId',
      description:
        'Exact stored paint page id carrying a surface (relief) layer.',
    },
    {
      name: 'enabled',
      required: true,
      kind: 'boolean',
      description:
        'True keeps the layer active; false disables it (bytes and strength retained, lighting/export treat the page as flat).',
    },
  ],
  description:
    'Enables or disables one paint page relief layer without touching its source bytes. A page with no surface layer rejects with missing-relief; a page shared with a locked/hidden part rejects with part-locked. One undo step.',
}

/** `remove-relief` (7t3.8): drop one page layer entirely. */
export const REMOVE_RELIEF_DECLARATION: EditCommandDeclaration = {
  type: 'remove-relief',
  schemaName: 'removeRelief',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'remove-relief',
    },
    {
      name: 'textureId',
      required: true,
      kind: 'referenceId',
      description:
        'Exact stored paint page id whose surface (relief) layer is removed.',
    },
  ],
  description:
    'Removes the surface (relief) layer of one paint page entirely (colour paint untouched). Removing a page with no layer is a no-op; a page shared with a locked/hidden part rejects with part-locked. One undo step.',
}

/**
 * `paint-pattern` (P02): expand the first pattern, `window-grid`, onto
 * one explicit face (`faceId`/`faceRef`) or a bounded existing face
 * selector (at most 64 mapped faces), through the shared shape
 * rasterizer. Panes are centred in each grid cell; cells whose
 * (column+row+phase) parity is even are filled with `color`, the rest
 * keep their texels (alternating windows). Targets are explicit: every
 * resolved face must already be mapped and unlocked — a locked or
 * unmapped member aborts the whole command before any write, and the
 * summed candidate-texel budget (paint-cost-exceeded) preflights too.
 */
export const PAINT_PATTERN_DECLARATION: EditCommandDeclaration = {
  type: 'paint-pattern',
  schemaName: 'paintPattern',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'paint-pattern' },
    {
      name: 'faceId',
      required: false,
      kind: 'referenceId',
      description:
        'Explicit single-face target, mutually exclusive with faceRef and selector: exactly one target mode (faceId, faceRef, or selector) must be supplied.',
    },
    FACE_REF_FIELD,
    {
      name: 'selector',
      required: false,
      kind: 'faceSelector',
      description:
        'Bounded existing face selector (same shape as recolor-faces), mutually exclusive with faceId/faceRef. At most 64 faces may resolve, and every resolved face must be mapped and unlocked or the command aborts untouched.',
    },
    {
      name: 'pattern',
      required: true,
      kind: 'enum',
      values: PAINT_PATTERN_VALUES,
      description:
        'Pattern kind. window-grid: alternating filled panes centred in a columns x rows grid over each face (parity cells keep their texels). vent: alternating slat bands (axis) of pitch-texel period over each face. grille: vent slats plus a perpendicular cross grid. hazard-bands: diagonal stripes from a shared periodic mask. dotted-lights: separated dots on the same periodic grid (aligned rows across faces).',
    },
    { name: 'color', required: true, kind: 'color' },
    {
      name: 'columns',
      required: false,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_PAINT_PATTERN_GRID_AXIS,
      description: 'Window-grid columns across the face. Defaults to 2.',
    },
    {
      name: 'rows',
      required: false,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_PAINT_PATTERN_GRID_AXIS,
      description: 'Window-grid rows down the face. Defaults to columns.',
    },
    {
      name: 'phase',
      required: false,
      kind: 'integer',
      minimum: 0,
      maximum: 1,
      description:
        'Parity phase: 0 fills even (column+row) cells, 1 fills odd cells. Defaults to 0. Window-grid only.',
    },
    {
      name: 'pitch',
      required: false,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_INDUSTRIAL_PANEL_PITCH,
      description:
        'Periodic texel pitch (vent/grille slat period; hazard-bands/dotted-lights mask period). Must be above zero. Defaults to 16.',
    },
    {
      name: 'axis',
      required: false,
      kind: 'enum',
      values: PAINT_SLAT_AXIS_VALUES,
      description:
        'Slat band direction (vent/grille only): horizontal bands stack down the face, vertical bands run across it. Defaults to horizontal.',
    },
    {
      name: 'border',
      required: false,
      kind: 'boolean',
      description:
        'Vent/grille only: also paint a frame along the face paint bounds (thickness max(1, pitch/4) texels). Defaults to false.',
    },
    {
      name: 'cross',
      required: false,
      kind: 'boolean',
      description:
        'Vent/grille only: also paint the perpendicular cross grid. Defaults to true for grille, false for vent.',
    },
    {
      name: 'width',
      required: false,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_INDUSTRIAL_PANEL_PITCH,
      description:
        'Hazard-bands/dotted-lights only: painted band width / dot diameter in texels (1..pitch). Defaults to ceil(pitch/2).',
    },
  ],
  description:
    'Paints the selected pattern onto the resolved mapped faces in one atomic command: window-grid panes, or vent/grille alternating slat bands (with optional cross grid and border frame), are filled through the shared draw rasterizer clipped to each face coverage, alternating gaps are preserved, and unrelated texels are untouched. Explicit paintable targets only — no slot is allocated: a locked or unmapped member, more than 64 faces, or a candidate-texel budget overrun rejects the whole command before any write. One undo step.',
}

/**
 * `industrial-panels` (P03): seeded panel patches over the paint bounds
 * of one explicit face (`faceId`/`faceRef`) or a bounded selector (at
 * most 64 mapped faces, exactly one target mode as `paint-pattern`).
 * The bounds are partitioned into a `pitch`-texel grid traversed
 * row-major; a face-specific mulberry32 stream (the scatter stream,
 * seeded per face from `seed`) draws once per cell and a cell becomes a
 * panel when its draw falls under `density`, taking palette colours
 * cyclically in traversal order. Locked/unmapped members and combined
 * candidate visits over budget abort before any write.
 */
export const INDUSTRIAL_PANELS_DECLARATION: EditCommandDeclaration = {
  type: 'industrial-panels',
  schemaName: 'industrialPanels',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'industrial-panels' },
    { name: 'faceId', required: false, kind: 'referenceId' },
    FACE_REF_FIELD,
    {
      name: 'selector',
      required: false,
      kind: 'faceSelector',
      description:
        'Bounded existing face selector, mutually exclusive with faceId/faceRef. At most 64 faces may resolve, and every resolved face must be mapped and unlocked or the command aborts untouched.',
    },
    {
      name: 'seed',
      required: true,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SCATTER_SEED,
      description:
        'Unsigned 32-bit seed for the deterministic mulberry32 scatter stream (integer ops only). Each face derives a stable face-specific sub-seed from it; equal seed and input produce equal slot bytes on every run and platform.',
    },
    {
      name: 'density',
      required: true,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description:
        'Normalized panel probability per grid cell in [0, 1]: 0 paints nothing, 1 panels every cell.',
    },
    {
      name: 'palette',
      required: true,
      kind: 'colorList',
      description:
        'Ordered RGBA palette (2..32 colours). Panels in row-major traversal order take colours cyclically in palette order.',
    },
    {
      name: 'pitch',
      required: false,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_INDUSTRIAL_PANEL_PITCH,
      description:
        'Texel-grid pitch: panel cells are pitch x pitch texels over the face paint bounds (edge cells clip to the bounds). Defaults to 16.',
    },
    {
      name: 'seamColor',
      required: false,
      kind: 'color',
      description:
        'Optional seam colour (P06): when supplied, one-texel seam lines are painted along every panel cell edge after the panels (edge-only; panel centers are untouched by seams).',
    },
    {
      name: 'wearColor',
      required: false,
      kind: 'color',
      description:
        'Optional seeded edge-wear colour (P06): panel perimeter texels are chipped to this colour by the face stream. Chips are edge-only (centers unworn) and clip to the bounds. Pairs with wearDensity.',
    },
    {
      name: 'wearDensity',
      required: false,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description:
        'Probability per panel-perimeter texel of a wear chip, finite in [0, 1]. Requires wearColor. Defaults to 0.25 when wearColor is supplied.',
    },
    {
      name: 'toneVariation',
      required: false,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description:
        'Optional subtle per-panel tone variation in [0, 1] (P06): each panel colour channel is scaled by a seeded factor in [1-variation, 1+variation] (alpha unchanged). 0 or omitted keeps palette colours exact.',
    },
  ],
  description:
    'Generates seeded industrial panel patches on the resolved mapped faces in one atomic command: the per-face paint bounds are partitioned into a pitch-texel grid traversed row-major, each cell draws once from a face-specific mulberry32 stream seeded by `seed`, and cells under `density` are filled with palette colours in order through the shared draw rasterizer (clipped to face coverage). No slot is allocated: a locked or unmapped member, more than 64 faces, or candidate visits over the shared budget aborts before any write. Equal seed and input yield equal slot bytes; one undo step.',
}

/** Most placements one `instance-group` command may stamp (I02). */
export const MAX_INSTANCE_PLACEMENTS = 64

/**
 * `instance-group` (I02): stamp several static copies of one source
 * group at explicit caller poses through the duplicate-group core, with
 * `linked: false` (materialized independent copies; linked instances
 * are a later release). Each named placement supplies the copy root's
 * absolute parent-local pose; node ids remap as
 * `${placementId}-${sourceId}` so the batch returns every copy's ids
 * deterministically. All placements preflight (duplicate placement or
 * generated ids, locks, keys, rig, budgets summed over every copy)
 * before the first copy is created.
 */
export const INSTANCE_GROUP_DECLARATION: EditCommandDeclaration = {
  type: 'instance-group',
  schemaName: 'instanceGroup',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'instance-group' },
    { name: 'groupId', required: true, kind: 'referenceId' },
    {
      name: 'linked',
      required: false,
      kind: 'boolean',
      description:
        'Link mode (I03): false (default) stamps independent static copies with no link records; true additionally records a source link per copy (correspondence + source signature) inspectable via kind=instances. Non-boolean values reject invalid-link-mode.',
    },
    {
      name: 'placements',
      required: true,
      kind: 'instancePlacementList',
      description:
        'Ordered named placements, 1..64, each {id, position, rotation?, scale?, name?}. Placement ids must be unique; every copied node id is `${placementId}-${sourceId}`. The pose replaces the copy root transform (omitted rotation/scale keep the source root values); descendants keep their source parent-local transforms.',
    },
  ],
  description:
    'Stamps several static, independently editable copies of one group subtree at explicit poses in one atomic command (duplicate-group copy semantics per placement: fresh part/vertex/face/texture ids and independent atlas regions, copied roots parented under the source root parent, no animation tracks). With linked:true each copy additionally records a source link (correspondence + signature, manifest v18) inspectable via kind=instances. Duplicate placement ids, generated-id collisions, locked nodes, authored keys or Shared Rig membership in the source subtree, and summed expansion budgets (parts/faces/work across all placements) preflight before anything is created, so a failed stamp preserves the whole pre-edit document. The whole stamp is one undo step; affected ids list every copied group, part and face.',
}

/** Primitive kinds accepted by `connect-points` (G06). */
export const CONNECT_PRIMITIVE_VALUES = ['box', 'cylinder'] as const

/**
 * `connect-points` (G06): one box/cylinder strut between two world
 * endpoints. The part is posed by midpoint, signed-axis rotation from
 * the primitive's Y axis to the normalized direction, and scale
 * (transverse size × length) — endpoints are met exactly. With a
 * parent group, endpoints convert world→parent-local; a parent whose
 * world matrix is not a similarity (non-uniform scale/shear) rejects
 * `parent-shear` because the transverse size would not represent.
 */
export const CONNECT_POINTS_DECLARATION: EditCommandDeclaration = {
  type: 'connect-points',
  schemaName: 'connectPoints',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'connect-points' },
    {
      name: 'primitive',
      required: true,
      kind: 'enum',
      values: CONNECT_PRIMITIVE_VALUES,
    },
    {
      name: 'partId',
      required: false,
      kind: 'stableId',
      description:
        'Optional caller-supplied stable id for the strut part, unique across parts and groups in the working document (duplicate-id at runtime). Omitted: the legacy generated id is used.',
    },
    { name: 'from', required: true, kind: 'vec3' },
    { name: 'to', required: true, kind: 'vec3' },
    {
      name: 'size',
      required: true,
      kind: 'number',
      minimum: 0,
      description:
        'Transverse size in world units: box cross-section side / cylinder diameter. Finite and > 0 (invalid-dimensions).',
    },
    {
      name: 'segments',
      required: false,
      kind: 'enum',
      values: ROUND_PRIMITIVE_SEGMENT_VALUES,
      description:
        'Cylinder radial segments 8, 16 or 32 (cylinder only; invalid-segments otherwise). Defaults to 8.',
    },
    {
      name: 'parentGroupId',
      required: false,
      kind: 'nullableReferenceId',
      description:
        'Optional parent group; endpoints are world points converted into its local space. Null or omitted means the scene root.',
    },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
  ],
  description:
    'Creates one box or cylinder strut connecting two world endpoints: midpoint pose, signed-axis rotation from the primitive Y axis to the normalized endpoint direction (deterministic roll via the shared shortest-arc helper), and scale = transverse size × endpoint distance, so both ends land exactly on the requested points. Optional parentGroupId parents the strut under that group with endpoints converted world→parent-local (uniform parent scale divides the local transverse size); a non-similarity parent world matrix rejects parent-shear. Zero-length endpoints reject zero-extent; size must be finite and positive (invalid-dimensions); segments pairs only with cylinder (invalid-segments). Flat editable primitive geometry, one undo step.',
}

/** Most faces one `distribute-details` command may sample across (G08). */
export const MAX_DISTRIBUTE_FACES = 64

/**
 * `distribute-details` (G08): scatter copies of one detail part across
 * selected faces with triangle-area sampling (probability proportional
 * to world area), barycentric anchors, the scatter mulberry32 stream,
 * bounded separation retries, optional normal alignment, and the
 * shared expansion budgets. Exactly one target mode: explicit
 * `faceIds` or a bounded `selector` resolving to at most 64 faces.
 */
export const DISTRIBUTE_DETAILS_DECLARATION: EditCommandDeclaration = {
  type: 'distribute-details',
  schemaName: 'distributeDetails',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'distribute-details' },
    {
      name: 'partId',
      required: true,
      kind: 'referenceId',
      description:
        'Detail part to copy (the rivet/detail source). Copies keep its parent, pivot and (without alignToNormal) rotation; the source is untouched and uncounted.',
    },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base. Copy k (1..count) is created with id `${idPrefix}-${k}`. The prefix itself is not created; any generated-id collision rejects the batch.',
    },
    {
      name: 'faceIds',
      required: false,
      kind: 'faceIdList',
      description:
        'Explicit surface faces to sample (1..64 stored ids, no duplicates), mutually exclusive with selector: exactly one target mode must be supplied.',
    },
    {
      name: 'selector',
      required: false,
      kind: 'faceSelector',
      description:
        'Bounded existing face selector (same shape as recolor-faces), mutually exclusive with faceIds. At most 64 faces may resolve; faces on locked parts reject part-locked.',
    },
    {
      name: 'seed',
      required: true,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SCATTER_SEED,
      description:
        'Unsigned 32-bit seed for the deterministic mulberry32 scatter stream (integer ops only; never Math.random). Equal seed and input produce identical anchors on every run.',
    },
    {
      name: 'count',
      required: true,
      kind: 'integer',
      minimum: MIN_EXPANSION_STEPS,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
      description:
        'Number of NEW detail copies to place, at most 256. Copies-only: the source detail is untouched and uncounted.',
    },
    {
      name: 'minSeparation',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Optional minimum world-space distance between anchors (finite >= 0). Candidates closer than this are resampled within the bounded attempt budget; unsatisfiable separation aborts the whole command leaving no copies.',
    },
    {
      name: 'alignToNormal',
      required: false,
      kind: 'boolean',
      description:
        'When true, each copy rotates its local +Y onto the sampled face normal (shortest arc, deterministic roll). Defaults to false (source rotation verbatim).',
    },
    {
      name: 'scaleRange',
      required: false,
      kind: 'scalarRange',
      description:
        'Inclusive sampled uniform-scale range: finite with 0 < min <= max. The sampled scalar multiplies every source scale component, drawn once per accepted copy after its anchor draws. Defaults to { min: 1, max: 1 } (source scale verbatim).',
    },
  ],
  atLeastOneOf: [['faceIds'], ['selector']],
  description:
    'Distributes copies of one detail part across selected faces (G08): faces are triangulated and sampled with probability proportional to world triangle area; each attempt draws a face, then barycentric coordinates from the scatter mulberry32 stream seeded by `seed`, placing the copy origin exactly on the sampled face. Optional minSeparation resamples too-close anchors within bounded attempts (100 per copy, 4096 per command); exhaustion rejects distribute-placement-failed leaving no copies. Copies follow duplicate-part semantics (fresh ids `${idPrefix}-${k}`, independent paint, no animation tracks) under the source parent, preflighted against the shared expansion budgets. Locked surface/source parts reject part-locked. One undo step.',
}

/** Seeded detail presets accepted by `detail-preset` (rei.1). */
export const DETAIL_PRESET_VALUES = [
  'vent',
  'access-cover',
  'machinery',
  'conduit',
] as const

/** Most detail copies one `detail-preset` command may plan (rei.1). */
export const MAX_DETAIL_PRESET_COPIES = 256

/** Most keep-out boxes one `detail-preset` command may declare (rei.1). */
export const MAX_DETAIL_KEEP_OUTS = 32

/**
 * Largest explicit `detail-preset` density, in expected placements per
 * square world unit (rei.1). The copy cap and expansion ledger still
 * bound the actual output.
 */
export const MAX_DETAIL_DENSITY = 4096

/**
 * `detail-preset` (rei.1): seeded industrial detail presets composed from
 * the existing panel plate, connect-points pose, surface sampling and
 * placement helpers. One output group owns every copy, so the assembly is
 * removable and the whole command is one undo step.
 */
export const DETAIL_PRESET_DECLARATION: EditCommandDeclaration = {
  type: 'detail-preset',
  schemaName: 'detailPreset',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'detail-preset' },
    {
      name: 'preset',
      required: true,
      kind: 'enum',
      values: DETAIL_PRESET_VALUES,
      description:
        'Industrial preset: "vent" (raised backplate plus three louvers), "access-cover" (raised plate plus handle), "machinery" (housing plus drum) or "conduit" (junction boxes joined by seeded cylinder runs).',
    },
    {
      name: 'groupId',
      required: true,
      kind: 'stableId',
      description:
        'Stable id of the new output group that owns every generated part. The group is created under parentGroupId; deleting it removes the whole removable assembly.',
    },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Stable id base for generated parts. Copy k claims `${idPrefix}-${k}` plus deterministic suffixes (`-louver-1`, `-handle`, `-drum`, `-run-k`); every generated id is preflighted for collisions and the 128-character cap before anything is created.',
    },
    {
      name: 'groupName',
      required: false,
      kind: 'clipName',
      description: 'Optional output group display name, defaulting to "Industrial Details".',
    },
    {
      name: 'parentGroupId',
      required: false,
      kind: 'nullableReferenceId',
      description:
        'Optional parent group for the output assembly; null or omitted means the scene root. Anchors are sampled in world space and converted through this parent transform, so a rotated parent keeps every preset aligned to its surface.',
    },
    {
      name: 'faceIds',
      required: false,
      kind: 'faceIdList',
      description:
        'Explicit surface faces to sample (1..64 stored ids, no duplicates), mutually exclusive with selector.',
    },
    {
      name: 'selector',
      required: false,
      kind: 'faceSelector',
      description:
        'Bounded existing face selector, mutually exclusive with faceIds. At most 64 faces may resolve; locked scope parts reject part-locked.',
    },
    {
      name: 'seed',
      required: true,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SCATTER_SEED,
      description:
        'Unsigned 32-bit mulberry32 seed (integer ops only; never Math.random). Equal seed and input reproduce identical placements; a different seed draws a different stream.',
    },
    {
      name: 'density',
      required: true,
      kind: 'number',
      minimum: 0.000001,
      maximum: MAX_DETAIL_DENSITY,
      description:
        'Expected detail copies per square world unit of eligible surface (finite, 0.000001..4096). The planned count is ceil(eligibleArea * density), clamped to 1..maxCount; preview reporting returns that count with every skipped face.',
    },
    {
      name: 'clearance',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Optional world-space clearance added around the preset footprint: anchors stay at least clearance + footprint from face boundary edges, and accepted anchors stay at least clearance + twice the footprint apart. Defaults to 0.',
    },
    {
      name: 'maxCount',
      required: false,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_DETAIL_PRESET_COPIES,
      description:
        'Optional upper bound on planned copies, 1..256, defaulting to 64. Density still decides the count below this cap.',
    },
    {
      name: 'scale',
      required: false,
      kind: 'number',
      minimum: 0.001,
      maximum: 1000,
      description:
        'Optional uniform preset size multiplier, finite and > 0, defaulting to 1. Scales geometry and footprint together.',
    },
    {
      name: 'keepOuts',
      required: false,
      kind: 'vec3BoxList',
      description:
        'Optional world-space keep-out boxes (at most 32), each an exact { min, max } vec3 box. An anchor inside any box (boundary inclusive) is rejected and resampled, so windows and protected fixtures stay clear.',
    },
    {
      name: 'baseColor',
      required: false,
      kind: 'color',
      description:
        'Optional RGBA integer override applied to every generated face; omitted keeps the preset palette.',
    },
  ],
  atLeastOneOf: [['faceIds'], ['selector']],
  description:
    'Places seeded industrial detail presets on bounded surface selections (rei.1): the selected faces are triangulated in world space and sampled with probability proportional to area from a mulberry32 stream, so equal seed+input reproduces identical anchors and a different seed varies them. Each accepted anchor becomes a preset assembly under one new output group, with the preset +Y aligned to the sampled face normal through the shared shortest-arc helper and the assembly placed exactly on the surface; rotated or scaled parent groups are respected because world anchors and normals are converted through the parent transform. Clearance keeps presets off face boundary edges and apart from one another; world-space keep-out boxes reject protected areas such as windows; faces on hidden parts, faces with no measurable area and faces too tight for the preset footprint are reported as skipped instead of poisoning the district. The planned copy count is ceil(eligibleArea * density) clamped to maxCount, and every generated part, face and vertex is counted before creation and preflighted against the shared expansion budgets. Presets compose existing builders: panel plates use the panelize-quad plate mesh, conduit runs use the connect-points midpoint/rotation/scale pose, and sampling/clearance/budgets reuse the detail scatter conventions. Source parts are read-only; only the new group and fresh flat editable parts are appended. Locked scope parts reject part-locked (including locked ancestors); invalid ids, scopes, seed, density, clearance, scale, keep-out boxes and unsatisfiable placement reject atomically. One undo step; previewable.',
}

/**
 * `make-unique` (I04): detach one linked instance by clearing only its
 * link record. Meshes, transforms and paint are untouched — the copy
 * becomes an ordinary static subtree that can then be edited/repainted
 * independently. One undo step restores the link.
 */
export const MAKE_UNIQUE_DECLARATION: EditCommandDeclaration = {
  type: 'make-unique',
  schemaName: 'makeUnique',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'make-unique' },
    {
      name: 'copyRootId',
      required: true,
      kind: 'referenceId',
      description:
        'Copy root group id of the linked instance to detach (any mapped copy node/face id of that instance also resolves to its link). Unknown or unlinked targets reject unknown-instance.',
    },
  ],
  description:
    'Detaches one linked instance (make-unique, I04): clears only the selected link record, leaving every mesh, transform and texel exactly in place. While linked, geometry/paint edits to descendants reject with linked-instance and a make-unique hint (root placement, material overrides and detachment stay allowed); after detaching the subtree edits and repaints independently. Source deletion is likewise protected while any link references it. One undo step restores the link.',
}

/**
 * `refresh-instances` (I05): propagate source-local child transforms
 * and vertex positions into linked copies whose topology is unchanged,
 * reusing stable destination ids and keeping each copy root's own
 * placement. Signatures advance to current; detached copies (no link)
 * are never touched.
 */
export const REFRESH_INSTANCES_DECLARATION: EditCommandDeclaration = {
  type: 'refresh-instances',
  schemaName: 'refreshInstances',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'refresh-instances' },
    {
      name: 'copyRootId',
      required: false,
      kind: 'referenceId',
      description:
        'Optional single instance to refresh (copy root id, or any mapped copy node/face id of that instance). Omitted refreshes every live link.',
    },
  ],
  description:
    'Refreshes linked instances from their sources at unchanged topology (I05/I06): node/face correspondence and per-part vertex counts must still match, otherwise the whole command rejects topology-mismatch on copyRootId leaving the document untouched. Each copy keeps its root placement and destination ids; descendant transforms and vertex positions are copied from the source-local records, mapped slot pixels propagate via face correspondence (copy-on-write per texture, destination UV placement preserved), named-material bindings resolve onto destination faces (unmapped pairs also take the source baseColor), and the stored signature advances to current — the signature also covers mapped paint, so paint-only source edits read stale until refresh. Detached (unlinked) copies are never touched. Locked destination nodes reject part-locked. One undo step.',
}

/**
 * `set-instance-material-override` (I07): set or clear one per-instance
 * named-material override on a linked copy. Resolution applies after
 * copying/refresh: destination faces whose source counterpart carries
 * `sourceMaterialId` take `replacementMaterialId` instead.
 */
export const SET_INSTANCE_MATERIAL_OVERRIDE_DECLARATION: EditCommandDeclaration = {
  type: 'set-instance-material-override',
  schemaName: 'setInstanceMaterialOverride',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-instance-material-override' },
    {
      name: 'copyRootId',
      required: true,
      kind: 'referenceId',
      description:
        'Linked instance to override (copy root id, or any mapped copy node/face id of that instance). Unknown/unlinked targets reject unknown-instance.',
    },
    {
      name: 'sourceMaterialId',
      required: true,
      kind: 'referenceId',
      description: 'Source named material to remap on this instance only. Must exist (unknown-material).',
    },
    {
      name: 'replacementMaterialId',
      required: true,
      kind: 'nullableReferenceId',
      description:
        'Replacement named material for this instance (must exist, unknown-material), or null to clear the override and restore the source binding.',
    },
  ],
  description:
    'Sets or clears one per-instance named-material override on a linked copy (I07): faces of this copy whose source counterpart is bound to sourceMaterialId resolve to replacementMaterialId instead, applied immediately and re-applied last on refresh-instances. Persisted by source material id in the link record (manifest v19); other copies and the source keep their bindings. Missing source/replacement materials reject unknown-material before any write; unknown instances reject unknown-instance. One undo step.',
}

/**
 * `set-instance-paint-override` (I09): protect mapped copy faces from
 * source paint propagation so each linked copy can carry its own sign.
 * Persisted by source part and face identity in the link record.
 */
export const SET_INSTANCE_PAINT_OVERRIDE_DECLARATION: EditCommandDeclaration = {
  type: 'set-instance-paint-override',
  schemaName: 'setInstancePaintOverride',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-instance-paint-override' },
    {
      name: 'copyRootId',
      required: true,
      kind: 'referenceId',
      description:
        'Linked instance whose faces become locally painted (copy root id, or any mapped copy node/face id of that instance). Unknown/unlinked targets reject unknown-instance.',
    },
    {
      name: 'faceIds',
      required: true,
      kind: 'faceIdList',
      description:
        'One to 64 distinct mapped copy face ids of this instance. Faces outside the instance reject foreign-face; already-solid faces reject unmapped-face; unmapped or unknown faces reject unknown-face.',
    },
  ],
  description:
    'Marks mapped copy faces as per-instance painted (I09): their destination slot pixels then survive refresh-instances while every other mapped face keeps following the source, all through the existing face regions and paint operations. The link stores the selection by source part and source face id (manifest v25), independent of any shared viewport texture cache. Texture paint outranks named-material overrides on those faces (mapped appearance precedence is unchanged). Overrides whose source identity disappears reject refresh with paint-override-conflict instead of silently dropping paint. Other copies and the source are untouched; one undo step restores the previous selection (an identical selection is a no-op).',
}

/**
 * `clear-instance-paint-override` (I09): release per-instance paint
 * protection. Pixels stay in place until the next refresh; omitted
 * `faceIds` clears the whole instance.
 */
export const CLEAR_INSTANCE_PAINT_OVERRIDE_DECLARATION: EditCommandDeclaration = {
  type: 'clear-instance-paint-override',
  schemaName: 'clearInstancePaintOverride',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'clear-instance-paint-override' },
    {
      name: 'copyRootId',
      required: true,
      kind: 'referenceId',
      description:
        'Linked instance to release (copy root id, or any mapped copy node/face id of that instance). Unknown/unlinked targets reject unknown-instance.',
    },
    {
      name: 'faceIds',
      required: false,
      kind: 'faceIdList',
      description:
        'Optional 1..64 distinct mapped copy face ids to release; omitted clears every paint override on the instance. Faces outside the live override set reject unknown-face.',
    },
  ],
  description:
    'Clears per-instance paint protection on a linked copy (I09): listed faces follow the source again on the next refresh and omitted faceIds clears the whole instance. Pixels are not rewritten until refresh, so one undo restores the selection without losing texels; stale faces reject unknown-face before any write. Other copies and the source are untouched.',
}

/**
 * Optional caller-supplied stable part id for a creation command (D01):
 * shared by add-mesh and the profile creators, mirroring add-part. Unique
 * across parts and groups in the working document; omitted keeps the
 * legacy generated id unchanged.
 */
const OPTIONAL_CREATION_PART_ID: EditFieldDeclaration = {
  name: 'partId',
  required: false,
  kind: 'stableId',
  description:
    'Optional caller-supplied stable id for the new part, unique across parts and groups in the working document (duplicate-id at runtime, checked on the working copy before any mesh id is created; the whole batch rolls back). Later commands in the same batch may address the new part by it. Omitted: the legacy generated id is used unchanged.',
}

/** Optional `parentGroupId` means the scene root; null means the same. */
const OPTIONAL_PARENT_GROUP_ID: EditFieldDeclaration = {
  name: 'parentGroupId',
  required: false,
  kind: 'nullableReferenceId',
  description: 'Optional parent group id; null or omitted means the scene root.',
}

/** `add-part`: primitive kind and parent-local position are required. */
export const ADD_PART_DECLARATION: EditCommandDeclaration = {
  type: 'add-part',
  schemaName: 'addPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'add-part' },
    {
      name: 'primitive',
      required: true,
      kind: 'enum',
      values: PRIMITIVE_KIND_VALUES,
    },
    { name: 'position', required: true, kind: 'vec3' },
    {
      name: 'partId',
      required: false,
      kind: 'stableId',
      description:
        'Optional caller-supplied stable id for the new part, unique across parts and groups in the working document (duplicate-id at runtime, checked before any mesh is created). Omitted: the legacy generated id is used unchanged.',
    },
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    {
      name: 'segments',
      required: false,
      kind: 'enum',
      values: ROUND_PRIMITIVE_SEGMENT_VALUES,
      description:
        'Radial segments for cylinder/tube/sphere only: 8, 16 or 32. Defaults to 8 when omitted; any other value or primitive pairing is invalid-segments at runtime.',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'Smooth-shading opt-in for cylinder/tube/sphere only (walls and sphere surface; caps and rims stay flat). Defaults to flat when omitted; a non-boolean value or other primitive pairing is invalid-smooth-shading at runtime.',
    },
    OPTIONAL_PARENT_GROUP_ID,
  ],
}

/** `create-group`: caller-supplied stable group id and a display name. */
export const CREATE_GROUP_DECLARATION: EditCommandDeclaration = {
  type: 'create-group',
  schemaName: 'createGroup',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-group' },
    { name: 'groupId', required: true, kind: 'stableId' },
    { name: 'name', required: true, kind: 'clipName' },
    OPTIONAL_PARENT_GROUP_ID,
    { name: 'position', required: false, kind: 'vec3' },
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
  ],
}

/** `reparent-node`: both ids required; null parent detaches to the root. */
export const REPARENT_NODE_DECLARATION: EditCommandDeclaration = {
  type: 'reparent-node',
  schemaName: 'reparentNode',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'reparent-node' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'parentGroupId',
      required: true,
      kind: 'nullableReferenceId',
      description: 'Target parent group id; null detaches to the scene root.',
    },
    {
      name: 'preserveMotion',
      required: false,
      kind: 'boolean',
      description:
        'Opt-in motion preservation: convert the moved root rest transform and its own keys across a static positive-uniform frame change; descendants keep their local tracks. Defaults to false (strict legacy move; keyed subtrees reject keyed-subtree).',
    },
  ],
}

/** `transform-group`: stable group id plus at least one transform field. */
export const TRANSFORM_GROUP_DECLARATION: EditCommandDeclaration = {
  type: 'transform-group',
  schemaName: 'transformGroup',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'transform-group' },
    { name: 'groupId', required: true, kind: 'stableId' },
    { name: 'position', required: false, kind: 'vec3' },
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
  ],
  atLeastOneOf: [['position'], ['rotation'], ['scale']],
}

/**
 * `set-world-transform`: absolute world pose for one existing node (N07).
 * `position` is the absolute world pivot position (required); `rotation`
 * and `scale` are absolute world components — omitted components keep
 * the node's current world values. Converted once via sceneMath in the
 * working hierarchy; the node's pivot is preserved.
 */
export const SET_WORLD_TRANSFORM_DECLARATION: EditCommandDeclaration = {
  type: 'set-world-transform',
  schemaName: 'setWorldTransform',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-world-transform' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'position',
      required: true,
      kind: 'vec3',
      description:
        'Absolute world pivot position of the node (required), in scene units.',
    },
    {
      name: 'rotation',
      required: false,
      kind: 'quaternion',
      description:
        'Absolute world rotation (XYZW quaternion). Omitted keeps the current world rotation.',
    },
    {
      name: 'scale',
      required: false,
      kind: 'positiveScale',
      description:
        'Absolute world scale, each component finite and positive. Omitted keeps the current world scale.',
    },
  ],
}

/**
 * Shared axis/degrees/space fields for the rotate commands (N08): one
 * axis-angle handler serves both, distinguishing local
 * postmultiplication from world premultiplication via `space`.
 */
const ROTATE_AXIS_FIELD: EditFieldDeclaration = {
  name: 'axis',
  required: true,
  kind: 'vec3',
  description:
    'Rotation axis (finite, non-zero; normalized by the handler). Local space: the node frame before this rotation. World space: the scene frame.',
}
const ROTATE_DEGREES_FIELD: EditFieldDeclaration = {
  name: 'degrees',
  required: true,
  kind: 'number',
  description:
    'Signed rotation angle in degrees (finite; normalized modulo 360 by the handler).',
}
const ROTATE_SPACE_FIELD: EditFieldDeclaration = {
  name: 'space',
  required: false,
  kind: 'enum',
  values: ['local', 'world'],
  description:
    "Rotation frame: 'local' postmultiplies the node rotation about the axis in its own frame; 'world' premultiplies about the axis through the world pivot, which stays fixed. Defaults to 'local'.",
}

/** `rotate-group`: rotate one existing group about its pivot (N08). */
export const ROTATE_GROUP_DECLARATION: EditCommandDeclaration = {
  type: 'rotate-group',
  schemaName: 'rotateGroup',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'rotate-group' },
    { name: 'groupId', required: true, kind: 'stableId' },
    ROTATE_AXIS_FIELD,
    ROTATE_DEGREES_FIELD,
    ROTATE_SPACE_FIELD,
  ],
}

/** `rotate-node`: rotate one existing part or group about its pivot (N08). */
export const ROTATE_NODE_DECLARATION: EditCommandDeclaration = {
  type: 'rotate-node',
  schemaName: 'rotateNode',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'rotate-node' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    ROTATE_AXIS_FIELD,
    ROTATE_DEGREES_FIELD,
    ROTATE_SPACE_FIELD,
  ],
}

/**
 * `align-axis`: align one signed node axis to a world direction (N09),
 * pivot fixed, shortest arc with a deterministic antiparallel fallback.
 */
export const ALIGN_AXIS_DECLARATION: EditCommandDeclaration = {
  type: 'align-axis',
  schemaName: 'alignAxis',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'align-axis' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'vec3',
      description:
        'Node-local signed axis to align (finite, non-zero; normalized), e.g. +Y of a cylinder as {x:0,y:1,z:0}.',
    },
    {
      name: 'target',
      required: true,
      kind: 'vec3',
      description:
        'Desired world direction for that axis (finite, non-zero; normalized).',
    },
  ],
}

/**
 * `look-at`: aim one node's signed forward axis at a world point or
 * another node's pivot (N10), position and scale preserved.
 */
export const LOOK_AT_DECLARATION: EditCommandDeclaration = {
  type: 'look-at',
  schemaName: 'lookAt',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'look-at' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'forward',
      required: true,
      kind: 'vec3',
      description:
        'Node-local signed forward axis to aim (finite, non-zero; normalized), e.g. a fighter nose +X as {x:1,y:0,z:0}.',
    },
    {
      name: 'up',
      required: false,
      kind: 'vec3',
      description:
        'Node-local signed up axis (finite, non-zero, perpendicular to forward). Defaults to the least-aligned canonical axis to forward.',
    },
    {
      name: 'worldUp',
      required: false,
      kind: 'vec3',
      description:
        'World-space up hint (finite, non-zero; normalized, then orthogonalized against the aim direction). Defaults to the node\'s current world up direction; a hint parallel to the aim direction falls back to the least-aligned canonical axis.',
    },
    {
      name: 'target',
      required: false,
      kind: 'vec3',
      description:
        'Absolute world target point. Exactly one of target/targetNodeId (coincident targets reject with invalid-target).',
    },
    {
      name: 'targetNodeId',
      required: false,
      kind: 'referenceId',
      description:
        'Existing part or group whose world pivot is the aim target. Mutually exclusive with target.',
    },
  ],
  atLeastOneOf: [['target'], ['targetNodeId']],
}

/**
 * `offset-along-axis`: translate one node a signed distance along a
 * node-local axis (N11), through the world conversion helper.
 */
export const OFFSET_ALONG_AXIS_DECLARATION: EditCommandDeclaration = {
  type: 'offset-along-axis',
  schemaName: 'offsetAlongAxis',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'offset-along-axis' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'vec3',
      description:
        'Node-local signed axis of movement (finite, non-zero; normalized by the handler).',
    },
    {
      name: 'distance',
      required: true,
      kind: 'number',
      description:
        'Signed distance in scene units along the local axis (finite; negative reverses, zero is a no-op). The world displacement is the parent-transformed local offset.',
    },
  ],
}

/**
 * `fit-between`: stretch and aim a centered primitive part so its long
 * axis spans two world endpoints (N12).
 */
export const FIT_BETWEEN_DECLARATION: EditCommandDeclaration = {
  type: 'fit-between',
  schemaName: 'fitBetween',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'fit-between' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'vec3',
      description:
        'Node-local long axis (finite, non-zero; must align with a canonical ±X/±Y/±Z axis). Only this dimension is scaled.',
    },
    {
      name: 'from',
      required: true,
      kind: 'vec3',
      description: 'First world endpoint (finite).',
    },
    {
      name: 'to',
      required: true,
      kind: 'vec3',
      description:
        'Second world endpoint (finite, distinct from from). The part pivot lands on the midpoint and its long-axis extents meet both endpoints.',
    },
  ],
}

/**
 * `attach-to-node`: reparent a node under a group at an explicit
 * parent-local pivot offset (N13), preserving world orientation by
 * default.
 */
export const ATTACH_TO_NODE_DECLARATION: EditCommandDeclaration = {
  type: 'attach-to-node',
  schemaName: 'attachToNode',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'attach-to-node' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'parentGroupId',
      required: true,
      kind: 'referenceId',
      description: 'Existing parent group to attach under.',
    },
    {
      name: 'offset',
      required: false,
      kind: 'vec3',
      description:
        'Parent-local pivot offset: the child pivot lands at this point in the parent frame (default: the parent node\'s pivot).',
    },
    {
      name: 'preserveWorld',
      required: false,
      kind: 'boolean',
      description:
        'When true (default), the child keeps its world rotation and scale across the reparent; when false, its local rotation and scale are kept verbatim.',
    },
  ],
}

/**
 * `place-on-face`: place a part flush on a face of another part (N14),
 * using the world normal and face center with a selected contact axis
 * and optional clearance gap.
 */
export const PLACE_ON_FACE_DECLARATION: EditCommandDeclaration = {
  type: 'place-on-face',
  schemaName: 'placeOnFace',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'place-on-face' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: false, kind: 'referenceId' },
    FACE_REF_FIELD,
    {
      name: 'axis',
      required: false,
      kind: 'vec3',
      description:
        'Node-local signed contact axis pointing into the target face (finite, non-zero; normalized). Defaults to the signed canonical axis most anti-aligned with the face world normal.',
    },
    {
      name: 'gap',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Clearance along the face normal between the facet plane and the part contact extent (finite, >= 0; default 0 = flush).',
    },
  ],
  atLeastOneOf: [['faceId'], ['faceRef']],
}

/**
 * `distribute-along-axis`: space ordered nodes' pivots evenly between
 * two explicit world endpoints (N15).
 */
export const DISTRIBUTE_ALONG_AXIS_DECLARATION: EditCommandDeclaration = {
  type: 'distribute-along-axis',
  schemaName: 'distributeAlongAxis',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'distribute-along-axis' },
    {
      name: 'nodeIds',
      required: true,
      kind: 'referenceIdList',
      description:
        'Ordered distinct part/group ids to distribute (2-64); nodeIds[0] lands on from and the last on to.',
    },
    {
      name: 'from',
      required: true,
      kind: 'vec3',
      description: 'First world endpoint (finite); the first node pivot lands exactly here.',
    },
    {
      name: 'to',
      required: true,
      kind: 'vec3',
      description:
        'Second world endpoint (finite, distinct from from); the last node pivot lands exactly here.',
    },
  ],
}

/**
 * `rotate-around-point`: orbit a node about a chosen world point (N16),
 * the world-space translated axis-angle variant of rotate-node.
 */
export const ROTATE_AROUND_POINT_DECLARATION: EditCommandDeclaration = {
  type: 'rotate-around-point',
  schemaName: 'rotateAroundPoint',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'rotate-around-point' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'vec3',
      description:
        'World rotation axis through the center (finite, non-zero; normalized by the handler).',
    },
    {
      name: 'degrees',
      required: true,
      kind: 'number',
      description:
        'Signed orbit angle in degrees (finite; normalized modulo 360; negative reverses the orbit).',
    },
    {
      name: 'center',
      required: true,
      kind: 'vec3',
      description:
        'World hub point the node orbits (finite). The pivot distance to this point (orbit radius) is preserved.',
    },
  ],
}

/** `set-part`: existing part plus at least one of name or baseColor. */
export const SET_PART_DECLARATION: EditCommandDeclaration = {
  type: 'set-part',
  schemaName: 'setPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
  ],
  atLeastOneOf: [['name'], ['baseColor']],
}

/** `set-pivot`: finite node-local pivot; keyed parts reject it at runtime. */
export const SET_PIVOT_DECLARATION: EditCommandDeclaration = {
  type: 'set-pivot',
  schemaName: 'setPivot',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-pivot' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'pivot', required: true, kind: 'vec3' },
  ],
  description:
    "Moves a part's node-local pivot while preserving its resting world pose. Send set-pivot before set-key; a keyed part rejects the change with keyed-target.",
}

/** `delete-part`: removes only that mesh part and its keyed tracks. */
export const DELETE_PART_DECLARATION: EditCommandDeclaration = {
  type: 'delete-part',
  schemaName: 'deletePart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
  ],
  description:
    'Removes one part and its keyed tracks. Textures still referenced by surviving parts keep a valid owner; unreferenced owned textures are removed.',
}

/**
 * `delete-group`: empty-only group removal by default, or an explicit
 * preview-pinned subtree removal. Appended last so the published
 * declaration order and generated schema only gain one entry.
 */
export const DELETE_GROUP_DECLARATION: EditCommandDeclaration = {
  type: 'delete-group',
  schemaName: 'deleteGroup',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-group' },
    { name: 'groupId', required: true, kind: 'referenceId' },
    {
      name: 'subtree',
      required: false,
      kind: 'boolean',
      description:
        'Remove the whole group subtree (nested groups and parts plus their animation tracks) instead of enforcing the empty-only default. Omitted or false keeps the aff.1 empty-only guard. A subtree containing Shared Rig controls or linked-instance nodes still rejects; locked descendants reject with part-locked. Requires previewRevision. Non-boolean values reject invalid-subtree.',
    },
    {
      name: 'previewRevision',
      required: false,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SAFE_INTEGER,
      description:
        'Required with subtree: the revision returned by the matching delete-group-preview query. Must equal the batch baseRevision (an older value rejects stale-preview; a value ahead rejects invalid-preview-revision).',
    },
  ],
  description:
    'Removes one group. Empty-only by default: only a group with no direct child parts or groups, no authored keys on the group, no Shared Rig control and no linked-instance mapping is removed, leaving every part, face, texture and other group untouched. groupId must name an existing group (unknown-group; a part id rejects with unknown-group and a distinct message). Empty-only refusals: group-not-empty, keyed-target, delete-group-rig-member, linked-instance. subtree:true removes the whole nested assembly and its tracks after a delete-group-preview pin; it refuses part-locked descendants, Shared Rig conflicts and linked dependencies that cannot be preserved, while shared textures keep a valid surviving owner and unrelated keys stay. Rejections leave the whole batch untouched. One undo step; removed group, part, texture and clip ids are reported.',
}

/**
 * `bulk-edit-parts`: filtered bulk properties over one bounded part scope
 * (aff.4). Appended last so the published declaration order and generated
 * schema only gain one entry.
 */
export const BULK_EDIT_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'bulk-edit-parts',
  schemaName: 'bulkEditParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bulk-edit-parts' },
    {
      name: 'scope',
      required: true,
      kind: 'partScope',
      description:
        'Bounded part scope: explicit partIds XOR groupId, an optional includeDescendants flag (groupId only) and an optional case-sensitive nameFilter. Matched parts resolve in document order.',
    },
    {
      name: 'previewRevision',
      required: true,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SAFE_INTEGER,
      description:
        'Revision returned by the matching bulk-edit-preview query. Must equal the batch baseRevision (older rejects stale-preview; ahead rejects invalid-preview-revision).',
    },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    { name: 'materialId', required: false, kind: 'referenceId' },
    { name: 'translation', required: false, kind: 'vec3' },
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
  ],
  atLeastOneOf: [
    ['name'],
    ['baseColor'],
    ['materialId'],
    ['translation'],
    ['rotation'],
    ['scale'],
  ],
  description:
    'Applies one transactional property patch to every part matched by a filtered scope: set-part name/baseColor semantics (mapped faces keep their texture and baseColor), assign-material materialId semantics on every face of each matched part, and one transform-parts world delta about the resolved set centre. Scope resolves in document order; explicit partIds are reordered and unknown ids reject unknown-part. At most 256 matched parts (part-scope-too-large). Every matched part must be unlocked (part-locked) and, when a transform is requested, visible (part-hidden); linked-instance descendants reject linked-instance except a material-only patch. previewRevision must equal baseRevision. An empty match is a successful no-op. One undo step.',
}

/** `duplicate-part`: existing part plus a fresh stable id. */
export const DUPLICATE_PART_DECLARATION: EditCommandDeclaration = {
  type: 'duplicate-part',
  schemaName: 'duplicatePart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'duplicate-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'newPartId', required: true, kind: 'stableId' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'mirrorAxis', required: false, kind: 'enum', values: EDIT_AXIS_VALUES },
  ],
  description:
    'Copies one part with fresh ids, independent textures and a fresh atlas region, or mirrors it across a parent-origin axis plane. The copy starts without animation tracks and newPartId is usable by later commands.',
}

/** `fill-face`: one face target (`faceId` xor `faceRef`) and a solid RGBA colour. */
export const FILL_FACE_DECLARATION: EditCommandDeclaration = {
  type: 'fill-face',
  schemaName: 'fillFace',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'fill-face' },
    { name: 'faceId', required: false, kind: 'stableId' },
    FACE_REF_FIELD,
    { name: 'color', required: true, kind: 'color' },
  ],
  atLeastOneOf: [['faceId'], ['faceRef']],
}

/** `create-clip`: stable clip id and name; endFrame and loop are optional. */
export const CREATE_CLIP_DECLARATION: EditCommandDeclaration = {
  type: 'create-clip',
  schemaName: 'createClip',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-clip' },
    { name: 'clipId', required: true, kind: 'stableId' },
    { name: 'name', required: true, kind: 'clipName' },
    {
      name: 'endFrame',
      required: false,
      kind: 'integer',
      minimum: MIN_END_FRAME,
      maximum: MAX_FRAME,
      description: 'Positive final frame; defaults to 24.',
    },
    {
      name: 'loop',
      required: false,
      kind: 'boolean',
      description: 'Playback loop flag; defaults to false.',
    },
  ],
}

/** `update-clip`: existing clip plus at least one mutable field. */
export const UPDATE_CLIP_DECLARATION: EditCommandDeclaration = {
  type: 'update-clip',
  schemaName: 'updateClip',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'update-clip' },
    { name: 'capturePoseId', required: false, kind: 'referenceId',
      description: 'Save the shared rig at poseFrame as a named pose. Supply poseName and omit clip metadata changes.' },
    { name: 'poseName', required: false, kind: 'clipName' },
    { name: 'poseFrame', required: false, kind: 'integer', minimum: 0, maximum: MAX_FRAME },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'name', required: false, kind: 'clipName' },
    {
      name: 'endFrame',
      required: false,
      kind: 'integer',
      minimum: MIN_END_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'loop', required: false, kind: 'boolean' },
  ],
  atLeastOneOf: [['name'], ['endFrame'], ['loop'], ['capturePoseId', 'poseName', 'poseFrame']],
}

/** `delete-clip`: existing clip id. */
export const DELETE_CLIP_DECLARATION: EditCommandDeclaration = {
  type: 'delete-clip',
  schemaName: 'deleteClip',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-clip' },
    { name: 'clipId', required: true, kind: 'referenceId' },
  ],
}

/** `set-key`: absolute pose; optional scale defaults to the rest scale. */
export const SET_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'set-key',
  schemaName: 'setKey',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-key' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'frame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'position', required: true, kind: 'vec3' },
    { name: 'rotation', required: true, kind: 'poseRotation' },
    { name: 'scale', required: false, kind: 'vec3' },
  ],
  description:
    "Upserts one absolute pose key. position is the absolute parent-space pivot location, rotation is the parent-local XYZW quaternion, and optional scale is the absolute local scale. Omitted scale keeps the target node's rest scale under the absolute-pose rule.",
}

/** `move-key`: existing key from one frame to another. */
export const MOVE_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'move-key',
  schemaName: 'moveKey',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'move-key' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'fromFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    {
      name: 'toFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
  ],
}

/** `delete-key`: existing key at one frame. */
export const DELETE_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'delete-key',
  schemaName: 'deleteKey',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-key' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    {
      name: 'frame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
  ],
}

/**
 * Allowlisted typed property names for one target kind (M02 registry).
 * R04 (lowpoly-modler-5pss.3.4) adds the `light` target kind with the
 * R02 typed-light lane properties; kind/property pairing is enforced
 * by the DSL validator and the planner (invalid-property-lane).
 */
export const PROPERTY_LANE_TARGET_KINDS = ['node', 'material', 'light'] as const
export const PROPERTY_LANE_NAMES = [
  'visible',
  'emissiveStrength',
  'emissive',
  'opacity',
  'tint',
  'enabled',
  'color',
  'intensity',
  'range',
  'innerAngleDegrees',
  'outerAngleDegrees',
  'shadowEnabled',
  'shadowWeight',
  'width',
  'height',
] as const

function propertySelectorFields(type: string): EditCommandDeclaration['fields'] {
  return [
    { name: 'type', required: true, kind: 'const', constValue: type },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'targetKind', required: true, kind: 'enum', values: PROPERTY_LANE_TARGET_KINDS },
    { name: 'targetId', required: true, kind: 'referenceId' },
    { name: 'property', required: true, kind: 'enum', values: PROPERTY_LANE_NAMES },
  ]
}

/** `set-property-key`: upsert one absolute typed property key (M03). */
export const SET_PROPERTY_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'set-property-key',
  schemaName: 'setPropertyKey',
  fields: [
    ...propertySelectorFields('set-property-key'),
    {
      name: 'frame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    {
      name: 'value',
      required: true,
      kind: 'propertyValue',
      description:
        'Absolute authored value: boolean for node.visible and light enabled/visible/shadowEnabled, finite number for material.emissiveStrength/opacity (domains 0-32 / 0-1) and light intensity/range/angles/shadowWeight/width/height, [r,g,b] triple for material.emissive/tint (linear) and light color (sRGB floats 0-1).',
    },
    { name: 'easing', required: false, kind: 'enum', values: ['linear', 'eased'] },
  ],
  description:
    'Upserts one typed property key on a clip lane identified by (targetKind,targetId,property). Only allowlisted properties are accepted; values are absolute (never multiplied by the rest value). Light lanes (targetKind light) key typed-lamp fields per the R02 registry; kind-inapplicable properties reject. One undo step.',
}

/** `replace-property-keys`: replace every key of one property lane (M03). */
export const REPLACE_PROPERTY_KEYS_DECLARATION: EditCommandDeclaration = {
  type: 'replace-property-keys',
  schemaName: 'replacePropertyKeys',
  fields: [
    ...propertySelectorFields('replace-property-keys'),
    {
      name: 'keys',
      required: true,
      kind: 'propertyKeyList',
      description: 'Bounded replacement key set: 1-1024 keys with distinct integer frames inside the clip.',
    },
  ],
  description:
    'Replaces all keys of one typed property lane as one undo step. Equivalent replacements are no-ops.',
}

/** `delete-property-key`: remove one property key (M03). */
export const DELETE_PROPERTY_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'delete-property-key',
  schemaName: 'deletePropertyKey',
  fields: [
    ...propertySelectorFields('delete-property-key'),
    {
      name: 'frame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
  ],
  description: 'Deletes one property key; deleting the final key removes the lane.',
}

/** `delete-property-track`: remove a whole property lane (M03). */
export const DELETE_PROPERTY_TRACK_DECLARATION: EditCommandDeclaration = {
  type: 'delete-property-track',
  schemaName: 'deletePropertyTrack',
  fields: propertySelectorFields('delete-property-track'),
  description: 'Deletes a whole typed property lane from a clip as one undo step.',
}

/** Typed lamp kinds (R01 records; mirrors `TYPED_LIGHT_KINDS`). */
export const TYPED_LAMP_KIND_VALUES = [
  'point',
  'spot',
  'directional',
  'rectangular',
] as const

/** Named lamp patch presets (mirrors `lampAuthoring.ts`). */
export const TYPED_LAMP_PRESET_VALUES = [
  'searchlight',
  'lantern',
  'flood',
  'panel',
] as const

function lampPatchFields(): EditCommandDeclaration['fields'] {
  return [
    {
      name: 'preset',
      required: false,
      kind: 'enum',
      values: TYPED_LAMP_PRESET_VALUES,
      description:
        'Named patch preset merged under explicit fields; kind-inapplicable preset fields are filtered (explicit inapplicable fields reject invalid-lamp).',
    },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'enabled', required: false, kind: 'boolean' },
    {
      name: 'intensity',
      required: false,
      kind: 'number',
      minimum: 0,
      description: 'Linear intensity multiplier, finite and >= 0.',
    },
    {
      name: 'color',
      required: false,
      kind: 'srgbTriple',
      description: 'Authored sRGB colour bytes [r,g,b] integers 0-255.',
    },
    {
      name: 'range',
      required: false,
      kind: 'number',
      minimum: 0,
      description: 'Cutoff range in meters, finite and > 0 (not directional).',
    },
    {
      name: 'innerAngleDegrees',
      required: false,
      kind: 'number',
      minimum: 0,
      description: 'Spot inner cone half-angle in degrees, 0 <= inner <= outer < 90.',
    },
    {
      name: 'outerAngleDegrees',
      required: false,
      kind: 'number',
      minimum: 0,
      description: 'Spot outer cone half-angle in degrees, 0 <= inner <= outer < 90.',
    },
    {
      name: 'width',
      required: false,
      kind: 'number',
      minimum: 0,
      description: 'Rectangular emitter width in meters, finite and > 0.',
    },
    {
      name: 'height',
      required: false,
      kind: 'number',
      minimum: 0,
      description: 'Rectangular emitter height in meters, finite and > 0.',
    },
    { name: 'shadowEnabled', required: false, kind: 'boolean' },
    {
      name: 'shadowWeight',
      required: false,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description: 'Shadow weight in [0,1].',
    },
  ]
}

/** `create-lamp`: append one typed cinematic lamp (R04). */
export const CREATE_LAMP_DECLARATION: EditCommandDeclaration = {
  type: 'create-lamp',
  schemaName: 'createLamp',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-lamp' },
    {
      name: 'lampId',
      required: false,
      kind: 'stableId',
      description: 'Explicit stable lamp id; omitted allocates the next free `${kind}-N` id. Duplicate ids reject duplicate-id.',
    },
    { name: 'kind', required: true, kind: 'enum', values: TYPED_LAMP_KIND_VALUES },
    ...lampPatchFields(),
    {
      name: 'parentNodeId',
      required: false,
      kind: 'nullableReferenceId',
      description: 'Parent part/group id, or null (default) for world space. Unknown ids reject unknown-node.',
    },
    { name: 'position', required: false, kind: 'vec3' },
    { name: 'rotation', required: false, kind: 'quaternion' },
    {
      name: 'aimTargetNodeId',
      required: false,
      kind: 'nullableReferenceId',
      description: 'Aim target part/group id; omitted/null = free rotation. Must not equal the parent (cyclic aim rejects invalid-lamp).',
    },
    { name: 'aimOffset', required: false, kind: 'vec3' },
    {
      name: 'preserveWorld',
      required: false,
      kind: 'boolean',
      description:
        'When true (or when worldPosition/worldRotation is supplied), place by intended world pose through the sampled parent inverse; singular parents reject invalid-lamp. Default false keeps position/rotation as parent-local values.',
    },
    { name: 'worldPosition', required: false, kind: 'vec3' },
    { name: 'worldRotation', required: false, kind: 'quaternion' },
  ],
  description:
    'Creates one typed cinematic lamp (point/spot/directional/rectangular) with kind defaults under explicit fields, in one undo step. The shared eight-slot local budget counts legacy points once plus enabled typed locals; overflow rejects invalid-lamp and never silently drops the ninth light. Read back sampled values with the lamps query.',
}

/** `patch-lamp`: patch one typed lamp by stable id (R04). */
export const PATCH_LAMP_DECLARATION: EditCommandDeclaration = {
  type: 'patch-lamp',
  schemaName: 'patchLamp',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'patch-lamp' },
    { name: 'lampId', required: true, kind: 'referenceId' },
    ...lampPatchFields(),
    {
      name: 'aimTargetNodeId',
      required: false,
      kind: 'nullableReferenceId',
      description: 'Aim target node id, or null to clear aiming (also drops aimOffset).',
    },
    {
      name: 'aimOffset',
      required: false,
      kind: 'vec3',
      description: 'Aim offset in target-parent space; requires an aim target (existing or supplied).',
    },
    { name: 'position', required: false, kind: 'vec3' },
    { name: 'rotation', required: false, kind: 'quaternion' },
  ],
  atLeastOneOf: [
    ['preset'],
    ['name'],
    ['enabled'],
    ['intensity'],
    ['color'],
    ['range'],
    ['innerAngleDegrees'],
    ['outerAngleDegrees'],
    ['width'],
    ['height'],
    ['shadowEnabled'],
    ['shadowWeight'],
    ['aimTargetNodeId'],
    ['aimOffset'],
    ['position'],
    ['rotation'],
  ],
  description:
    'Patches one typed lamp (named preset merged under explicit fields) as one undo step. Unknown lamps reject unknown-lamp; kind-inapplicable fields, broken cone order and budget overflow reject invalid-lamp.',
}

/** `attach-lamp`: reparent one typed lamp (R04). */
export const ATTACH_LAMP_DECLARATION: EditCommandDeclaration = {
  type: 'attach-lamp',
  schemaName: 'attachLamp',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'attach-lamp' },
    { name: 'lampId', required: true, kind: 'referenceId' },
    {
      name: 'parentNodeId',
      required: true,
      kind: 'nullableReferenceId',
      description: 'New parent part/group id, or null for world space.',
    },
    {
      name: 'preserveWorld',
      required: false,
      kind: 'boolean',
      description:
        'Default true: preserve the evaluated world pose through the sampled parent inverse (singular/unresolved definitions reject invalid-lamp). False keeps the authored local pose verbatim.',
    },
  ],
  description:
    'Reparents one typed lamp in one undo step. A parented lamp then travels with its parent through animation with no transform keys on the lamp. Aiming at the new parent rejects invalid-lamp as cyclic.',
}

/** `aim-lamp`: set or clear one lamp aim target (R04). */
export const AIM_LAMP_DECLARATION: EditCommandDeclaration = {
  type: 'aim-lamp',
  schemaName: 'aimLamp',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'aim-lamp' },
    { name: 'lampId', required: true, kind: 'referenceId' },
    {
      name: 'aimTargetNodeId',
      required: true,
      kind: 'nullableReferenceId',
      description: 'Aim target part/group id, or null for free rotation.',
    },
    { name: 'aimOffset', required: false, kind: 'vec3' },
  ],
  description:
    'Sets or clears the aim target of one typed lamp in one undo step; aimOffset lives in the target parent space and requires a target. Cyclic aims (target = parent) reject invalid-lamp.',
}

/** `convert-legacy-light`: legacy point to typed lamp (R04). */
export const CONVERT_LEGACY_LIGHT_DECLARATION: EditCommandDeclaration = {
  type: 'convert-legacy-light',
  schemaName: 'convertLegacyLight',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'convert-legacy-light' },
    {
      name: 'legacyId',
      required: true,
      kind: 'referenceId',
      description: 'Existing legacy presentation point-light id; unknown ids reject invalid-lamp.',
    },
    {
      name: 'lampId',
      required: false,
      kind: 'stableId',
      description: 'Typed lamp id for the converted record; omitted allocates the next free `${kind}-N`.',
    },
    {
      name: 'kind',
      required: false,
      kind: 'enum',
      values: ['point', 'spot'],
      description: 'Converted kind (default point; spot for a searchlight cone).',
    },
    ...lampPatchFields(),
    {
      name: 'parentNodeId',
      required: false,
      kind: 'nullableReferenceId',
      description: 'Parent for the converted lamp, or null (default) for world space.',
    },
    { name: 'position', required: false, kind: 'vec3' },
    { name: 'rotation', required: false, kind: 'quaternion' },
    {
      name: 'aimTargetNodeId',
      required: false,
      kind: 'nullableReferenceId',
    },
    { name: 'aimOffset', required: false, kind: 'vec3' },
    {
      name: 'preserveWorld',
      required: false,
      kind: 'boolean',
      description:
        'When true with a parent, the legacy world position is converted through the sampled parent inverse; otherwise position defaults to the legacy world values as parent-local values.',
    },
    { name: 'worldPosition', required: false, kind: 'vec3' },
    { name: 'worldRotation', required: false, kind: 'quaternion' },
  ],
  description:
    'Converts one legacy presentation point light into a typed lamp, freeing its local slot in the same transaction (budget-neutral, one undo step). Colour, intensity and range carry over exactly; patch fields (preset/angles/shadow/aim/parent) apply to the converted record.',
}

/** `delete-lamp`: remove one typed lamp with dependencies (R04). */
export const DELETE_LAMP_DECLARATION: EditCommandDeclaration = {
  type: 'delete-lamp',
  schemaName: 'deleteLamp',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-lamp' },
    { name: 'lampId', required: true, kind: 'referenceId' },
  ],
  description:
    'Deletes one typed lamp and every light property lane targeting it, atomically in one undo step. Unknown lamps reject unknown-lamp.',
}

/** `animate-rotation`: bake a signed procedural spin into ordinary pose keys. */
export const ANIMATE_ROTATION_DECLARATION: EditCommandDeclaration = {
  type: 'animate-rotation',
  schemaName: 'animateRotation',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'animate-rotation' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    { name: 'axis', required: true, kind: 'enum', values: EDIT_AXIS_VALUES },
    {
      name: 'turns',
      required: true,
      kind: 'number',
      minimum: -MAX_ANIMATE_ROTATION_TURNS,
      maximum: MAX_ANIMATE_ROTATION_TURNS,
      description:
        'Signed number of full turns (may be fractional, never zero). Negative turns spin the opposite way; the baked keys preserve that direction.',
    },
    {
      name: 'startFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    {
      name: 'endFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_END_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'phaseDegrees', required: false, kind: 'number' },
    {
      name: 'onConflict',
      required: false,
      kind: 'enum',
      values: ANIMATE_ROTATION_CONFLICT_VALUES,
    },
  ],
  description:
    'Bakes a signed procedural spin about one local axis into ordinary pose keys on an existing clip. The rest pose is the node\'s current local position and rotation in the working document; each key stores that rest position verbatim and rotation axisQuat(axis, phaseDegrees + 360*turns*(frame-startFrame)/(endFrame-startFrame)) * restRotation, with no scale (keys inherit the rest scale). Sampling uses at most 90 degrees between steps (MAX_ROTATION_STEP_DEGREES) so shortest-arc interpolation preserves signed full turns, always includes exact startFrame/endFrame keys, and requires one distinct frame per step (animate-rotation-range-too-short) and at most 2048 keys (animate-rotation-key-cap). Existing keys on the (clip,node) track inside [startFrame,endFrame] reject by default with animate-rotation-conflict (count and first frame in the message); onConflict "overwrite" replaces only the in-range keys. Integer turns close the loop as rotations (endpoint equals start rotation, quaternion sign may flip); fractional turns end elsewhere and loop with a jump. Like set-key, animation authoring bypasses the part lock policy. One undo step.',
}

/** `animate-orbit`: bake pivot orbits for one or more nodes with per-target phase stagger. */
export const ANIMATE_ORBIT_DECLARATION: EditCommandDeclaration = {
  type: 'animate-orbit',
  schemaName: 'animateOrbit',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'animate-orbit' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    {
      name: 'nodeIds',
      required: true,
      kind: 'referenceIdList',
      description:
        'One to 64 distinct stored part or group ids. Target i uses phaseCycles + i*staggerCycles; each target orbits from its own rest pose.',
    },
    { name: 'axis', required: true, kind: 'enum', values: EDIT_AXIS_VALUES },
    { name: 'pivot', required: true, kind: 'vec3' },
    {
      name: 'cycles',
      required: true,
      kind: 'number',
      minimum: -MAX_ANIMATE_ORBIT_CYCLES,
      maximum: MAX_ANIMATE_ORBIT_CYCLES,
      description:
        'Signed number of full orbits over the range (may be fractional, never zero). Negative cycles orbit the opposite way.',
    },
    {
      name: 'startFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    {
      name: 'endFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_END_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'phaseCycles', required: false, kind: 'number' },
    { name: 'staggerCycles', required: false, kind: 'number' },
    { name: 'alignRotation', required: false, kind: 'boolean' },
    {
      name: 'onConflict',
      required: false,
      kind: 'enum',
      values: ANIMATE_MOTION_CONFLICT_VALUES,
    },
  ],
  description:
    'Bakes pivot orbits into ordinary pose keys on an existing clip for one or more nodes. All motion is in each node\'s parent-local space: target i (list order) has phase phaseCycles + i*staggerCycles cycles, progress p=(frame-startFrame)/(endFrame-startFrame), theta=360*(cycles*p+phase) degrees, position pivot + R_axis(theta)*(restPosition-pivot) and, when alignRotation is true (the default), rotation axisQuat(axis,theta)*restRotation; with alignRotation false the rest rotation is stored verbatim. Rest poses are each node\'s current local transform in the working document. Sampling reuses the animate-rotation baker: steps=ceil(|360*cycles|/90), exact start/end keys, one distinct frame per step (animate-orbit-range-too-short), at most 2048 keys per target (animate-orbit-key-cap) and 8192 keys across all targets (animate-total-key-cap). Existing in-range keys on any target track reject the whole batch by default with animate-orbit-conflict; onConflict "overwrite" replaces only the in-range keys per target. Integer cycles close the loop (endpoint equals start pose for any phase); fractional cycles end elsewhere. Keys carry no scale. Like set-key, animation authoring bypasses the part lock policy. One undo step.',
}

/** `animate-oscillate`: bake positional sine oscillation for one or more nodes. */
export const ANIMATE_OSCILLATE_DECLARATION: EditCommandDeclaration = {
  type: 'animate-oscillate',
  schemaName: 'animateOscillate',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'animate-oscillate' },
    { name: 'rotationWave', required: false, kind: 'boolean',
      description: 'Bake a local rotation wave in degrees around direction. Uses nodeIds order, phaseCycles and staggerCycles (default one cycle across chain). Samples original position and scale. Locked targets reject.' },
    { name: 'frameStep', required: false, kind: 'integer', minimum: 1, maximum: MAX_FRAME,
      description: 'Rotation wave sample interval. Defaults to one frame, including the end frame.' },
    { name: 'endAmplitude', required: false, kind: 'number', minimum: 0,
      description: 'Rotation wave peak degrees on the last node. Amplitude varies linearly along the chain.' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    {
      name: 'nodeIds',
      required: true,
      kind: 'referenceIdList',
      description:
        'One to 64 distinct stored part or group ids. Target i uses phaseCycles + i*staggerCycles.',
    },
    { name: 'direction', required: true, kind: 'vec3' },
    {
      name: 'amplitude',
      required: true,
      kind: 'number',
      minimum: 0,
      description:
        'Peak offset in metres along the normalized direction. Zero bakes the rest pose at every key.',
    },
    {
      name: 'cycles',
      required: true,
      kind: 'number',
      minimum: -MAX_ANIMATE_OSCILLATE_CYCLES,
      maximum: MAX_ANIMATE_OSCILLATE_CYCLES,
      description:
        'Signed number of full sine cycles over the range (may be fractional, never zero).',
    },
    {
      name: 'startFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    {
      name: 'endFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_END_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'phaseCycles', required: false, kind: 'number' },
    { name: 'staggerCycles', required: false, kind: 'number' },
    {
      name: 'onConflict',
      required: false,
      kind: 'enum',
      values: ANIMATE_MOTION_CONFLICT_VALUES,
    },
  ],
  description:
    'Bakes a positional sine oscillation into ordinary pose keys on an existing clip for one or more nodes, in each node\'s parent-local space. The direction is normalized (a zero vector rejects). Target i has phase phaseCycles + i*staggerCycles cycles; with p=(frame-startFrame)/(endFrame-startFrame) its position is restPosition + dirHat*amplitude*sin(2*pi*(cycles*p+phase)) and its rotation is the rest rotation verbatim (no scale is stored, so the rest scale applies). Sampling uses SAMPLES_PER_CYCLE (16) samples per cycle: steps=ceil(|cycles|*16), exact start/end keys, one distinct frame per step (animate-oscillate-range-too-short), at most 2048 keys per target (animate-oscillate-key-cap) and 8192 across all targets (animate-total-key-cap). Existing in-range keys on any target track reject the whole batch by default with animate-oscillate-conflict; onConflict "overwrite" replaces only the in-range keys per target. Integer cycles close the loop for any phase; fractional cycles end elsewhere. Like set-key, animation authoring bypasses the part lock policy. One undo step.',
}

/** `animate-pulse`: bake scale pulsing for one or more nodes (scale-bearing keys). */
export const ANIMATE_PULSE_DECLARATION: EditCommandDeclaration = {
  type: 'animate-pulse',
  schemaName: 'animatePulse',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'animate-pulse' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    {
      name: 'nodeIds',
      required: true,
      kind: 'referenceIdList',
      description:
        'One to 64 distinct stored part or group ids. Target i uses phaseCycles + i*staggerCycles.',
    },
    {
      name: 'amplitude',
      required: true,
      kind: 'number',
      minimum: 0,
      maximum: 0.9999999999999999,
      description:
        'Relative scale amplitude in [0,1). The scale factor 1+amplitude*sin(...) stays strictly positive; values >= 1 reject (invalid-pulse-amplitude).',
    },
    {
      name: 'cycles',
      required: true,
      kind: 'number',
      minimum: -MAX_ANIMATE_OSCILLATE_CYCLES,
      maximum: MAX_ANIMATE_OSCILLATE_CYCLES,
      description:
        'Signed number of full sine cycles over the range (may be fractional, never zero).',
    },
    {
      name: 'startFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    {
      name: 'endFrame',
      required: true,
      kind: 'integer',
      minimum: MIN_END_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'phaseCycles', required: false, kind: 'number' },
    { name: 'staggerCycles', required: false, kind: 'number' },
    {
      name: 'onConflict',
      required: false,
      kind: 'enum',
      values: ANIMATE_MOTION_CONFLICT_VALUES,
    },
  ],
  description:
    'Bakes a scale pulse into ordinary pose keys on an existing clip for one or more nodes, in each node\'s parent-local space. Target i has phase phaseCycles + i*staggerCycles cycles; with p=(frame-startFrame)/(endFrame-startFrame) the factor is 1+amplitude*sin(2*pi*(cycles*p+phase)) and the key scale is restScale*factor on every axis (position and rotation stay at rest verbatim). Amplitude must lie in [0,1) so the factor never reaches zero or flips sign (values >= 1 reject with invalid-pulse-amplitude); amplitude 0 writes the rest scale on every key. Scale is stored on the keys (PoseKey.scale): playback and GLB export treat a key without scale as the node rest scale and interpolate scale linearly between neighbouring keys. Sampling uses SAMPLES_PER_CYCLE (16): steps=ceil(|cycles|*16), exact start/end keys, one distinct frame per step (animate-pulse-range-too-short), at most 2048 keys per target (animate-pulse-key-cap) and 8192 across all targets (animate-total-key-cap). Existing in-range keys on any target track reject the whole batch by default with animate-pulse-conflict; onConflict "overwrite" replaces only the in-range keys per target. Integer cycles close the loop for any phase; fractional cycles end elsewhere. Like set-key, animation authoring bypasses the part lock policy. One undo step.',
}

/** `make-face-paintable`: allocates the shared atlas slot for one face target (`faceId` xor `faceRef`). */
export const MAKE_FACE_PAINTABLE_DECLARATION: EditCommandDeclaration = {
  type: 'make-face-paintable',
  schemaName: 'makeFacePaintable',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'make-face-paintable',
    },
    { name: 'faceId', required: false, kind: 'referenceId' },
    FACE_REF_FIELD,
  ],
  atLeastOneOf: [['faceId'], ['faceRef']],
}

/** `set-group-pivot`: finite node-local pivot; keyed groups reject it at runtime. */
export const SET_GROUP_PIVOT_DECLARATION: EditCommandDeclaration = {
  type: 'set-group-pivot',
  schemaName: 'setGroupPivot',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'set-group-pivot',
    },
    { name: 'groupId', required: true, kind: 'referenceId' },
    { name: 'pivot', required: true, kind: 'vec3' },
  ],
  description:
    "Moves a group's node-local pivot while preserving its resting world pose. Send set-group-pivot before set-key; a keyed group rejects the change with keyed-target, a locked group or locked descendant with part-locked, and an identical pivot is a no-op.",
}

/** `capture-shared-rig`: top-level root, namespace and explicit replace intent. */
export const CAPTURE_SHARED_RIG_DECLARATION: EditCommandDeclaration = {
  type: 'capture-shared-rig',
  schemaName: 'captureSharedRig',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'capture-shared-rig',
    },
    { name: 'rootGroupId', required: true, kind: 'referenceId' },
    { name: 'exportNamespace', required: true, kind: 'rigNamespace' },
    {
      name: 'replace',
      required: false,
      kind: 'boolean',
      description:
        'Explicit replacement intent for an existing differing declaration. Replacing also requires a distinct exportNamespace.',
    },
  ],
  description:
    'Captures an existing top-level group and its current nested groups as the project Shared Rig. Repeating the same root and namespace over an identical layout is a no-op. A differing existing declaration rejects with shared-rig-exists unless replace is true, and replacement with the existing namespace rejects with invalid-rig-namespace.',
}

/** `clear-shared-rig`: removes only the declaration; absent is a no-op. */
export const CLEAR_SHARED_RIG_DECLARATION: EditCommandDeclaration = {
  type: 'clear-shared-rig',
  schemaName: 'clearSharedRig',
  fields: [
    {
      name: 'type',
      required: true,
      kind: 'const',
      constValue: 'clear-shared-rig',
    },
  ],
  description:
    'Removes the Shared Rig declaration only. Pivot groups, meshes and clips stay in the editable project; clearing an absent declaration is a no-op.',
}

/** Scoped-weight modes accepted by `set-skin-weights` (W1). */
export const SKIN_WEIGHT_MODE_VALUES = ['rigid', 'two-joint', 'envelope'] as const
/** Bounds for `bind-skin` rows (one committed revision per accepted bind). */
export const MAX_SKIN_ROWS_PER_COMMAND = 2048
export const MAX_SKIN_INFLUENCES_PER_ROW = 32

/** `bind-skin`: explicit weighted rows for one part (rig adopt via adoptFamilyRevision). */
export const BIND_SKIN_DECLARATION: EditCommandDeclaration = {
  type: 'bind-skin',
  schemaName: 'bindSkin',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bind-skin' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'rows', required: true, kind: 'skinRowList' },
    { name: 'adoptFamilyRevision', required: false, kind: 'boolean' },
  ],
  description:
    'Binds (or rebinds) one part to the document Shared Rig with explicit per-vertex influence rows in one committed revision. Rebinding a part stamped with a differing family revision requires adoptFamilyRevision true.',
}

/** `set-skin-weights`: scoped W1 weight authoring (rigid/two-joint/envelope). */
export const SET_SKIN_WEIGHTS_DECLARATION: EditCommandDeclaration = {
  type: 'set-skin-weights',
  schemaName: 'setSkinWeights',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-skin-weights' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'operationId', required: true, kind: 'stableId' },
    { name: 'mode', required: true, kind: 'enum', values: SKIN_WEIGHT_MODE_VALUES },
    { name: 'bindingName', required: false, kind: 'clipName' },
    { name: 'bindingA', required: false, kind: 'clipName' },
    { name: 'bindingB', required: false, kind: 'clipName' },
    { name: 'weightA', required: false, kind: 'number' },
    { name: 'radius', required: false, kind: 'number' },
    { name: 'vertexIds', required: false, kind: 'referenceIdList' },
    { name: 'lockedVertexIds', required: false, kind: 'referenceIdList' },
  ],
  description:
    'Applies one scoped weight-authoring operation (W1) to the named vertices (default: all vertices of the part). rigid needs bindingName; two-joint needs bindingA/bindingB/weightA; envelope needs radius and uses the rig joint segments derived from the document. Provenance operationId must cover every touched vertex.',
}

/** `bind-procedural-chain`: bind a recipe-owned loft part from its persisted cross sections (W2). */
export const BIND_PROCEDURAL_CHAIN_DECLARATION: EditCommandDeclaration = {
  type: 'bind-procedural-chain',
  schemaName: 'bindProceduralChain',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bind-procedural-chain' },
    { name: 'partId', required: true, kind: 'referenceId' },
  ],
  description:
    'Plans and binds one recipe-owned procedural loft part (W2) from its persisted longitudinal-loft recipe cross sections, in one committed revision. A part without a matching recipe rejects because row guessing across topology is refused.',
}

/** `transfer-weights`: project weights from a skinned source to a fitted target (W3). */
export const TRANSFER_WEIGHTS_DECLARATION: EditCommandDeclaration = {
  type: 'transfer-weights',
  schemaName: 'transferWeights',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'transfer-weights' },
    { name: 'sourcePartId', required: true, kind: 'referenceId' },
    { name: 'targetPartId', required: true, kind: 'referenceId' },
    { name: 'maxDistance', required: true, kind: 'number' },
    { name: 'minNormalDot', required: true, kind: 'number' },
    { name: 'targetVertexIds', required: false, kind: 'referenceIdList' },
    { name: 'sourceVertexIds', required: false, kind: 'referenceIdList' },
    { name: 'sourceFaceIds', required: false, kind: 'referenceIdList' },
    { name: 'sourceBindings', required: false, kind: 'referenceIdList' },
    { name: 'allowedBindings', required: false, kind: 'referenceIdList' },
    { name: 'adoptFamilyRevision', required: false, kind: 'boolean' },
  ],
  description:
    'Transfers weights (W3) from a skinned source part to a fitted target part in the same document by rest-space closest projection, bounded by explicit maxDistance and minNormalDot, in one committed revision.',
}

/** `replace-component`: rigid component swap into a rig slot from a same-document source root (R5). */
export const REPLACE_COMPONENT_DECLARATION: EditCommandDeclaration = {
  type: 'replace-component',
  schemaName: 'replaceComponent',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'replace-component' },
    { name: 'slotId', required: true, kind: 'referenceId' },
    { name: 'sourceRootId', required: true, kind: 'referenceId' },
    { name: 'sourceId', required: false, kind: 'referenceId' },
    { name: 'sourceRevision', required: false, kind: 'integer', minimum: 0 },
    { name: 'expectedSourceRevision', required: false, kind: 'integer', minimum: 0 },
    { name: 'rollDegrees', required: false, kind: 'number' },
    { name: 'offset', required: false, kind: 'vec3' },
    { name: 'prefix', required: false, kind: 'stableId' },
  ],
  description:
    'Replaces the occupant of one Shared Rig slot (R5) with a rigid component rooted at an existing group in the same document, in one committed revision. Cross-document sources stay with the native picker/component tools; no filesystem path is accepted.',
}

/** `exchange-weighted-module`: install a weighted module extracted from a same-document donor root (M1). */
export const EXCHANGE_WEIGHTED_MODULE_DECLARATION: EditCommandDeclaration = {
  type: 'exchange-weighted-module',
  schemaName: 'exchangeWeightedModule',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'exchange-weighted-module' },
    { name: 'slotId', required: true, kind: 'referenceId' },
    { name: 'sourceRootId', required: true, kind: 'referenceId' },
    { name: 'componentId', required: false, kind: 'referenceId' },
    { name: 'sourceRevision', required: false, kind: 'integer', minimum: 0 },
    { name: 'expectedSourceRevision', required: false, kind: 'integer', minimum: 0 },
    { name: 'prefix', required: false, kind: 'stableId' },
  ],
  description:
    'Extracts a weighted or rigid module from an existing donor root in the same document and exchanges it into the named rig slot (M1) in one committed revision, preserving the source skins under fresh ids.',
}

/** `close-loop`: copies resolved frame-zero poses to the end of open tracks. */
export const CLOSE_LOOP_DECLARATION: EditCommandDeclaration = {
  type: 'close-loop',
  schemaName: 'closeLoop',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'close-loop' },
    { name: 'clipId', required: true, kind: 'referenceId' },
  ],
  description:
    'For a clip with loop enabled, copies the resolved frame-zero pose to the end frame of each open track. Already-closed and empty looping clips are no-ops; a one-shot clip rejects with clip-not-looping. Enable looping first through update-clip.',
}

/** `repeat-node-tracks`: bake selected closed tracks into a new clip. */
export const REPEAT_NODE_TRACKS_DECLARATION: EditCommandDeclaration = {
  type: 'repeat-node-tracks',
  schemaName: 'repeatNodeTracks',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'repeat-node-tracks' },
    { name: 'sourceClipId', required: true, kind: 'referenceId' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'cycles', required: true, kind: 'integer', minimum: 2, maximum: 32 },
    { name: 'nodeIds', required: true, kind: 'repeatNodeIds' },
  ],
  description: 'Copies 1–32 distinct closed node tracks from a looping source into a new looping clip whose duration is cycles times the source duration.',
}

/** `set-edge-length`: one part edge resized symmetrically about its midpoint. */
export const SET_EDGE_LENGTH_DECLARATION: EditCommandDeclaration = {
  type: 'set-edge-length',
  schemaName: 'setEdgeLength',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-edge-length' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'vertexIds',
      required: true,
      kind: 'vertexIdPair',
      description:
        'Exactly two distinct stored vertex ids on the part that form one edge.',
    },
    {
      name: 'length',
      required: true,
      kind: 'number',
      minimum: 0,
      description:
        'Positive part-local edge length; zero, negative or non-finite values are invalid-edge-length at runtime.',
    },
  ],
  description:
    'Moves both endpoints symmetrically about the saved midpoint in part-local units, keeping face loops and UVs. A length that would collapse or flip a neighbouring face rejects with invalid-edge-length.',
}

/** `set-face-shading`: set or clear the authored smooth flag on one part. */
export const SET_FACE_SHADING_DECLARATION: EditCommandDeclaration = {
  type: 'set-face-shading',
  schemaName: 'setFaceShading',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-face-shading' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'smoothShading',
      required: true,
      kind: 'boolean',
      description:
        'True sets the authored smooth-shading flag; false clears it. Sidedness and paint are preserved.',
    },
    {
      name: 'faceIds',
      required: false,
      kind: 'referenceIdList',
      description:
        'Optional nonempty list of known unique face ids on the part. Omission selects every face on the part.',
    },
  ],
  description:
    'Sets or clears the authored smooth-shading flag on the named faces, or on every face of the part when faceIds is omitted. Unknown, foreign or duplicate face ids reject at runtime.',
}

/** `cut-face`: split one convex quad along opposite edges with conforming neighbours. */
export const CUT_FACE_DECLARATION: EditCommandDeclaration = {
  type: 'cut-face',
  schemaName: 'cutFace',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'cut-face' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: true, kind: 'referenceId' },
    {
      name: 'direction',
      required: true,
      kind: 'enum',
      values: [0, 1],
      description:
        'Which pair of opposite edges the cut joins: 0 uses edges 0 and 2, 1 uses edges 1 and 3, in the face loop order.',
    },
    {
      name: 'fraction',
      required: true,
      kind: 'number',
      minimum: CUT_FACE_MIN_FRACTION,
      maximum: CUT_FACE_MAX_FRACTION,
      description:
        'Cut position along each cut edge, from 0.05 through 0.95 inclusive.',
    },
  ],
  description:
    'Cuts the requested convex quad using the editor opposite-edge ordering and conforming neighbour edits. The child containing the original first corner keeps the source face id; affine paint and effective sidedness are preserved. Ineligible geometry rejects with ineligible-cut and non-affine paint with unsupported-paint-mapping.',
}

/** `bevel-edge`: bevel one eligible convex edge and allocate paint for the strip. */
export const BEVEL_EDGE_DECLARATION: EditCommandDeclaration = {
  type: 'bevel-edge',
  schemaName: 'bevelEdge',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bevel-edge' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'vertexIds',
      required: true,
      kind: 'vertexIdPair',
      description:
        'Exactly two distinct stored vertex ids on the part that form one eligible convex edge.',
    },
    {
      name: 'width',
      required: true,
      kind: 'number',
      minimum: 0,
      description:
        'Positive part-local setback width; zero, negative or non-finite values are invalid-bevel-width at runtime.',
    },
    {
      name: 'segments',
      required: true,
      kind: 'enum',
      values: BEVEL_EDGE_SEGMENT_VALUES,
      description: 'Strip segment count: 1, 2 or 3.',
    },
  ],
  description:
    'Bevels one eligible convex edge, preserving the retained patches and allocating paint for the new strip in the candidate. The whole batch is discarded when the width, topology, paint map or allocation fails.',
}

/** `transform-parts`: one world delta about the shared selection centre. */
export const TRANSFORM_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'transform-parts',
  schemaName: 'transformParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'transform-parts' },
    {
      name: 'partIds',
      required: true,
      kind: 'referenceIdList',
      description:
        'Unique stored part ids to transform together; at least two members at runtime.',
    },
    {
      name: 'translation',
      required: false,
      kind: 'vec3',
      description:
        'Optional world-space translation delta applied about the shared centre.',
    },
    {
      name: 'rotation',
      required: false,
      kind: 'quaternion',
      description:
        'Optional world-space XYZW quaternion delta about the shared centre; defaults to identity.',
    },
    {
      name: 'scale',
      required: false,
      kind: 'positiveScale',
      description:
        'Optional positive world-space scale multipliers about the shared centre; defaults to unit scale.',
    },
  ],
  atLeastOneOf: [['translation'], ['rotation'], ['scale']],
  description:
    'Applies one world-space delta about the combined world-bounds centre of the listed parts: T(c+t) * R * S * T(-c). A translation-only delta preserves each part rotation and signed scale; a singular or shear-producing result for any member rejects the whole batch with transform-not-representable.',
}

/** `group-parts`: caller-id sibling grouping with an identity group. */
export const GROUP_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'group-parts',
  schemaName: 'groupParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'group-parts' },
    {
      name: 'partIds',
      required: true,
      kind: 'referenceIdList',
      description:
        'Unique stored sibling part ids to group; at least two members at runtime.',
    },
    { name: 'groupId', required: true, kind: 'stableId' },
    { name: 'name', required: true, kind: 'clipName' },
  ],
  description:
    'Groups unique sibling parts under a new caller-supplied group whose local matrix is identity with its pivot at the group centre, so every child keeps its world placement. Reports the new group and the old parent when its child links change.',
}

/** `weld-parts`: worker-backed solid union into an explicit destination. */
export const WELD_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'weld-parts',
  schemaName: 'weldParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'weld-parts' },
    {
      name: 'partIds',
      required: true,
      kind: 'referenceIdList',
      description:
        'Unique stored sibling part ids to fuse; at least two members at runtime.',
    },
    {
      name: 'destinationId',
      required: true,
      kind: 'referenceId',
      description:
        'One of partIds. Its id, local transform, pivot and parent are preserved; the other inputs are consumed.',
    },
  ],
  description:
    'Fuses closed sibling solids into the destination through the cancellable Weld worker (desktop MCP asynchronous apply_edits path only). The rebuilt exterior is flat and single-sided; compatible paint transfers directly and mixed surfaces are baked. Unsupported solids, disconnected exteriors and paint allocation failures discard the whole batch.',
}

/** `linear-array`: bounded declarative repetition of one part along an offset. */
export const LINEAR_ARRAY_DECLARATION: EditCommandDeclaration = {
  type: 'linear-array',
  schemaName: 'linearArray',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'linear-array' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'offset',
      required: true,
      kind: 'vec3',
      description:
        'Parent-local { x, y, z } offset added once per step. Step k sits at the source position plus k times offset. A zero offset stacks copies on the source.',
    },
    {
      name: 'count',
      required: true,
      kind: 'integer',
      minimum: MIN_EXPANSION_STEPS,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
      description:
        'Total steps in the array, at most 256. With includeSource true (the default) step 0 is the existing source and steps 1..count-1 are new copies, so count 1 is a no-op. With includeSource false, steps 1..count are new copies and the source is not counted.',
    },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base. Step k is created with id `${idPrefix}-${k}` (for example prefix "row", step 2 -> "row-2"). The prefix itself is not created; any generated-id collision rejects the batch.',
    },
    {
      name: 'includeSource',
      required: false,
      kind: 'boolean',
      description:
        'Whether step 0 is the existing source part. Defaults to true: the source keeps its id and steps 1..count-1 are new copies. False creates steps 1..count as new copies and leaves the source uncounted.',
    },
  ],
  description:
    'Creates a bounded row of independent editable copies of one part (duplicate-part semantics: fresh part/vertex/face/texture ids, fresh atlas regions, no animation tracks) at parent-local positions source + k*offset for steps k>=1, parented exactly like the source and named `${source name} ${k}`. Generation is preflighted against the shared expansion budgets (steps and faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands) before anything is created; over-budget input rejects with expansion-budget-exceeded and leaves the document unchanged. The whole array is one undo step.',
}

/** `radial-array`: bounded declarative repetition of one part around an axis through a pivot. */
export const RADIAL_ARRAY_DECLARATION: EditCommandDeclaration = {
  type: 'radial-array',
  schemaName: 'radialArray',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'radial-array' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'axis', required: true, kind: 'enum', values: EDIT_AXIS_VALUES },
    {
      name: 'pivot',
      required: true,
      kind: 'vec3',
      description:
        'Parent-local { x, y, z } centre of rotation. Each copy position is the pivot plus the source position relative to the pivot, rotated about the axis by its step angle. A source at the pivot (radius zero) stacks copies at the pivot.',
    },
    {
      name: 'sweepDegrees',
      required: true,
      kind: 'number',
      minimum: -MAX_RADIAL_SWEEP_DEGREES,
      maximum: MAX_RADIAL_SWEEP_DEGREES,
      description:
        'Signed total sweep in degrees, from -360 to 360; negative sweeps mirror the angles. A complete circle (|sweep| = 360) divides the sweep by the total step count so the last copy stops one step short of the seam and never duplicates the first position; a partial arc divides by total steps minus one so both endpoints are inclusive. Beyond ±360 is invalid-sweep.',
    },
    {
      name: 'count',
      required: true,
      kind: 'integer',
      minimum: MIN_EXPANSION_STEPS,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
      description:
        'Total steps in the array, at most 256. With includeSource true (the default) step 0 is the existing source and steps 1..count-1 are new copies, so count 1 is a no-op. With includeSource false, steps 1..count are new copies and the source is not counted (the divisor uses count+1 total slots including the uncounted source slot).',
    },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base. Step k is created with id `${idPrefix}-${k}`. The prefix itself is not created; any generated-id collision rejects the batch.',
    },
    {
      name: 'phaseDegrees',
      required: false,
      kind: 'number',
      description:
        'Initial angle offset in degrees, added to every copy step angle: step k sits at phaseDegrees + k * stepAngle. Defaults to 0. The included source (step 0) is never moved, so phase shifts only the copies. A zero sweep stacks every copy at the phase angle.',
    },
    {
      name: 'alignRotation',
      required: false,
      kind: 'boolean',
      description:
        'Whether each copy rotation is the step axis rotation composed with the source rotation (axisRotation(stepAngle) * sourceRotation, so copies face along the circle). Defaults to true. False keeps the source rotation verbatim on every copy.',
    },
    {
      name: 'includeSource',
      required: false,
      kind: 'boolean',
      description:
        'Whether step 0 is the existing source part. Defaults to true: the source keeps its id and steps 1..count-1 are new copies. False creates steps 1..count as new copies and leaves the source uncounted.',
    },
  ],
  description:
    'Creates a bounded circular arrangement of independent editable copies of one part (duplicate-part semantics: fresh part/vertex/face/texture ids, fresh atlas regions, no animation tracks) around a parent-local pivot and axis, parented exactly like the source and named `${source name} ${k}`. Step k position is pivot + axisRotation(phaseDegrees + k*stepAngle) * (source position - pivot), where stepAngle is sweepDegrees divided by the total step count for a complete circle (|sweep| = 360, seam-free: the last copy never duplicates the first position) or by total steps minus one for a partial arc (endpoints inclusive); total steps is count with includeSource (default) or count + 1 without it. Generation is preflighted against the shared expansion budgets (steps and faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands) before anything is created; over-budget input rejects with expansion-budget-exceeded and leaves the document unchanged. The whole array is one undo step.',
}

/**
 * `radial-group-array`: bounded declarative repetition of one group subtree
 * around a parent-local axis through an explicit pivot, reusing the
 * `radial-array` seam and include-source rules plus the `instance-group`
 * copy/link core.
 */
export const RADIAL_GROUP_ARRAY_DECLARATION: EditCommandDeclaration = {
  type: 'radial-group-array',
  schemaName: 'radialGroupArray',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'radial-group-array' },
    { name: 'groupId', required: true, kind: 'referenceId' },
    { name: 'axis', required: true, kind: 'enum', values: EDIT_AXIS_VALUES },
    {
      name: 'pivot',
      required: true,
      kind: 'vec3',
      description:
        'Parent-local { x, y, z } centre of rotation. Each copy-root position is the pivot plus the source group root position relative to the pivot, rotated about the axis by its step angle. A source root at the pivot (radius zero) stacks copies at the pivot.',
    },
    {
      name: 'sweepDegrees',
      required: true,
      kind: 'number',
      minimum: -MAX_RADIAL_SWEEP_DEGREES,
      maximum: MAX_RADIAL_SWEEP_DEGREES,
      description:
        'Signed total sweep in degrees, from -360 to 360; negative sweeps mirror the angles. A complete circle (|sweep| = 360) divides the sweep by the total step count so the last copy stops one step short of the seam and never duplicates the first position; a partial arc divides by total steps minus one so both endpoints are inclusive. Beyond ±360 is invalid-sweep.',
    },
    {
      name: 'count',
      required: true,
      kind: 'integer',
      minimum: MIN_EXPANSION_STEPS,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
      description:
        'Total ring slots, at most 256. With includeSource true (the default) step 0 is the existing source group and steps 1..count-1 are new copies, so count 1 is a no-op. With includeSource false, steps 1..count are new copies and the source slot is not counted (the divisor uses count+1 total slots including the uncounted source slot).',
    },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base. Step k uses placement id `${idPrefix}-${k}` and every copied node (copy root included) remaps to `${idPrefix}-${k}-${sourceId}`. The prefix itself is not created; any generated-id collision or over-length generated id rejects the batch.',
    },
    {
      name: 'phaseDegrees',
      required: false,
      kind: 'number',
      description:
        'Initial angle offset in degrees, added to every copy step angle: step k sits at phaseDegrees + k * stepAngle. Defaults to 0. The included source (step 0) is never moved, so phase shifts only the copies. A zero sweep stacks every copy at the phase angle.',
    },
    {
      name: 'alignRotation',
      required: false,
      kind: 'boolean',
      description:
        'Whether each copy-root rotation is the step axis rotation composed with the source root rotation (axisRotation(stepAngle) * sourceRotation, so copies face along the circle). Defaults to true. False keeps the source root rotation verbatim on every copy; descendants keep their source parent-local transforms either way.',
    },
    {
      name: 'includeSource',
      required: false,
      kind: 'boolean',
      description:
        'Whether step 0 is the existing source group. Defaults to true: the source keeps its id and is not recreated or moved, and steps 1..count-1 are new copies. False creates steps 1..count as new copies and leaves the source uncounted.',
    },
    {
      name: 'linked',
      required: false,
      kind: 'boolean',
      description:
        'Link mode, exactly as instance-group: false (default) stamps independent static copies with no link records; true additionally records a source link per copy (correspondence + signature) inspectable via kind=instances. Non-boolean values reject invalid-link-mode.',
    },
    {
      name: 'recipe',
      required: false,
      kind: 'boolean',
      description:
        'VUB.5 persistence opt-in. When true the resolved ring (and its attached spokes) is recorded as a version-24 radial-assembly recipe owning every slot id, pose and digest so `update-radial-assembly` can change count/radius/phase/sweep and `bake-recipe` can drop ownership. Defaults to false, so ordinary arrays stay byte-identical.',
    },
    {
      name: 'spokePartId',
      required: false,
      kind: 'referenceId',
      description:
        'Spoke template part id inside the source group subtree (`recipe: true` only). Every slot receives a fitted copy whose long axis spans the hub (the pivot) and the district ring anchor; the included source slot fits this template itself.',
    },
    {
      name: 'spokeAxis',
      required: false,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Canonical spoke part-local long axis used by fit-between (x by default). The template must be a centered primitive along this axis.',
    },
    {
      name: 'spokeRingOffset',
      required: false,
      kind: 'vec3',
      description:
        'District-local contact offset marking the ring end of every spoke (default origin). The hub end is always the assembly pivot.',
    },
    {
      name: 'spokeHubInset',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Distance pulled in from the hub end along the spoke; defaults to 0 and must stay below the slot span.',
    },
    {
      name: 'spokeRingInset',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Distance pulled in from the ring end along the spoke; defaults to 0 and must stay below the slot span.',
    },
  ],
  description:
    'Creates a bounded circular arrangement of independent editable copies of one group subtree around a parent-local pivot and axis (duplicate-group copy semantics: fresh part/vertex/face/texture ids and independent atlas regions, copied paint, no animation tracks), with the radial-array seam rules: step k copy-root position is pivot + axisRotation(phaseDegrees + k*stepAngle) * (source root position - pivot), stepAngle is sweepDegrees divided by the total step count for a complete circle (|sweep| = 360, seam-free) or by total steps minus one for a partial arc (endpoints inclusive), and total steps is count with includeSource (default) or count + 1 without it. Copy roots are parented under the source root parent and named `${source root name} ${k}`; descendant nodes are named `${source name} copy`. With alignRotation (default) a copy-root rotation is axisRotation(stepAngle) composed with the source rotation; otherwise the source rotation is kept verbatim. With linked:true each copy records a source link as instance-group does. Nested parts, textures and expanded work are planned together against the shared expansion budgets before the first copy; duplicate placement or generated ids, locked nodes, authored keys, Shared Rig membership and over-budget input reject with expansion-budget-exceeded (or the matching guard code) and the document unchanged, with the exact overrun reported (including copy and per-copy part/face/vertex counts) on `count`. With recipe:true the resolved ring is persisted as a radial-assembly recipe and, when spokePartId names a centered part inside the source subtree, every slot receives a fit-between copy spanning the pivot and its district ring anchor (spokeAxis/spokeRingOffset/spokeHubInset/spokeRingInset) before ownership is recorded. The whole array is one undo step.',
}

/** `mirror-group`: duplicate a group subtree as an editable mirrored hierarchy. */
export const MIRROR_GROUP_DECLARATION: EditCommandDeclaration = {
  type: 'mirror-group',
  schemaName: 'mirrorGroup',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'mirror-group' },
    { name: 'groupId', required: true, kind: 'referenceId' },
    { name: 'axis', required: true, kind: 'enum', values: EDIT_AXIS_VALUES },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base. Every mirrored node keeps its source id behind the prefix: source id `wing` with prefix `mir` is created as `mir-wing`, source group `root` as `mir-root`. The prefix itself is not created; any generated-id collision or over-length generated id rejects the batch.',
    },
    {
      name: 'name',
      required: false,
      kind: 'clipName',
      description:
        'Display name for the mirrored root group only. Defaults to `${source root name} mirror`. Descendant groups and parts are always named `${source name} mirror`.',
    },
  ],
  description:
    'Duplicates one group subtree as an editable mirrored hierarchy (duplicate-part/mirror-part copy semantics per part: fresh part/vertex/face/texture ids, fresh atlas regions, reversed face loops with UVs paired to their corners). The mirror plane is the named axis plane through the origin of the source root group\'s parent space; the mirrored root is parented under that same parent, descendant ids are remapped as `${idPrefix}-${sourceId}`, and every descendant origin and vertex lands on the reflection of its source point in that parent space. Generation is preflighted against the shared expansion budgets (faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands) before anything is created; over-budget input rejects with expansion-budget-exceeded and leaves the document unchanged. Locked nodes, authored keys and Shared Rig membership inside the subtree reject explicitly. An empty group mirrors to an empty mirrored group. The whole mirror is one undo step.',
}

/** `duplicate-group`: deep static copy of one group subtree without mirroring (I01). */
export const DUPLICATE_GROUP_DECLARATION: EditCommandDeclaration = {
  type: 'duplicate-group',
  schemaName: 'duplicateGroup',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'duplicate-group' },
    { name: 'groupId', required: true, kind: 'referenceId' },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base. Every copied node keeps its source id behind the prefix: source id `wing` with prefix `cpy` is created as `cpy-wing`, source group `ship` as `cpy-ship`. The prefix itself is not created; any generated-id collision or over-length generated id rejects the batch.',
    },
    {
      name: 'name',
      required: false,
      kind: 'clipName',
      description:
        'Display name for the copied root group only. Defaults to `${source root name} copy`. Descendant groups and parts are always named `${source name} copy`.',
    },
    {
      name: 'offset',
      required: false,
      kind: 'vec3',
      description:
        'Parent-space offset added to the copy root position only (descendants keep their source parent-local transforms). Omitted keeps the copy at the source world placement.',
    },
  ],
  description:
    'Duplicates one group subtree as a deep, editable static copy (duplicate-part/mirror-group copy semantics per part: fresh part/vertex/face/texture ids and its own atlas regions, so painting or transforming either side never affects the other). Unlike mirror-group there is no reflection: every copied node keeps its source parent-local position, rotation, scale and pivot verbatim, descendant ids are remapped as `${idPrefix}-${sourceId}`, and the copy root is parented under the source root\'s parent (plus the optional parent-space `offset`), so world placement is preserved. Copied parts start without animation tracks. Generation is preflighted against the shared expansion budgets (faces per command; generated parts, faces and parts+faces+vertices work per batch) before anything is created; over-budget input rejects with expansion-budget-exceeded and leaves the document unchanged. Locked nodes, authored keys and Shared Rig membership inside the subtree reject explicitly. An empty group copies to an empty group. The whole copy is one undo step.',
}

/** `scatter-parts`: bounded deterministic seeded repetition of one part inside parent-local bounds. */
export const SCATTER_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'scatter-parts',
  schemaName: 'scatterParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'scatter-parts' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base. Copy k (1..count) is created with id `${idPrefix}-${k}`. The prefix itself is not created; any generated-id collision rejects the batch.',
    },
    {
      name: 'seed',
      required: true,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SCATTER_SEED,
      description:
        'Unsigned 32-bit mulberry32 seed (a safe integer from 0 to 4294967295). The same seed and command shape against the same document always produce identical placements; a different seed produces a different stream. Math.random is never used.',
    },
    {
      name: 'bounds',
      required: true,
      kind: 'vec3Box',
      description:
        'Parent-local { min, max } box as exact { x, y, z } records. Each copy origin is sampled componentwise in the inclusive range [min, max] per axis (min = max is legal). Malformed, non-finite or min > max boxes are invalid-bounds.',
    },
    {
      name: 'count',
      required: true,
      kind: 'integer',
      minimum: MIN_EXPANSION_STEPS,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
      description:
        'Number of NEW copies to create, at most 256. scatter-parts is copies-only: the source is untouched and uncounted (there is no includeSource).',
    },
    {
      name: 'rotationDegrees',
      required: false,
      kind: 'scalarRange',
      description:
        'Inclusive sampled rotation-angle range in degrees, finite with min <= max and both ends within -360..360. Defaults to { min: 0, max: 360 } (a full-turn random orientation). The sampled angle rotates about a randomly drawn axis and is premultiplied onto the source rotation (axisRotation * sourceRotation); { min: 0, max: 0 } keeps the source rotation.',
    },
    {
      name: 'scaleRange',
      required: false,
      kind: 'scalarRange',
      description:
        'Inclusive sampled uniform-scale range: finite with 0 < min <= max. The sampled scalar multiplies every source scale component. Defaults to { min: 1, max: 1 } (source scale verbatim).',
    },
    {
      name: 'exclusions',
      required: false,
      kind: 'vec3BoxList',
      description:
        'Optional parent-local exclusion boxes (at most 32), each { min, max } like bounds. A sampled origin inside any exclusion (boundary inclusive) is rejected and resampled. Defaults to no exclusions.',
    },
  ],
  description:
    'Creates `count` independent editable seeded-scatter copies of one part (duplicate-part semantics: fresh part/vertex/face/texture ids, fresh atlas regions, no animation tracks), parented exactly like the source and named `${source name} ${k}` with deterministic ids `${idPrefix}-${k}`; the source is untouched and uncounted. Placement is deterministic: a mulberry32 PRNG seeded by `seed` (integer ops via Math.imul/>>>0 only; never Math.random). Each sample is nextUint32()/4294967295 in [0, 1], mapped inclusively into its range and clamped against rounding, so both range ends are reachable. Stream order per attempt is position x, y, z; an attempt landing inside an exclusion (boundary inclusive) is discarded after exactly those three draws and resampled. An accepted attempt then draws a rotation axis triple (components 2u-1, normalized; a near-zero axis with squared norm below 1e-12 is discarded and redrawn), the rotation angle, and the uniform scale scalar — in that order — even when a range is omitted or degenerate. The copy origin is sampled in `bounds` (parent-local, inclusive); rotation is axisRotation(angle) * sourceRotation, normalized; scale is the sampled scalar times the source scale. Overlaps between copies are not checked (point sampling only, no volume). Placement attempts are bounded (100 per copy, 4096 per command); if `count` copies cannot be placed within the caps the whole command rejects with scatter-placement-failed before any copy is created and publishes nothing. Generation is also preflighted against the shared expansion budgets (steps and faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands); over-budget input rejects with expansion-budget-exceeded. The whole scatter is one undo step.',
}

/** `create-arc`: one editable open tubular arc swept in the XZ plane about +Y. */
export const CREATE_ARC_DECLARATION: EditCommandDeclaration = {
  type: 'create-arc',
  schemaName: 'createArc',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-arc' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'radius',
      required: true,
      kind: 'number',
      description:
        'Centreline radius from the +Y axis, in model units. Finite and greater than 0; otherwise invalid-arc-radius.',
    },
    {
      name: 'tubeRadius',
      required: true,
      kind: 'number',
      description:
        'Tube cross-section radius. Finite, greater than 0 and strictly less than radius; at or past radius the tube hole closes and the swept ring self-intersects (invalid-arc-tube-radius).',
    },
    {
      name: 'spanDegrees',
      required: true,
      kind: 'number',
      minimum: -MAX_ARC_SPAN_DEGREES,
      maximum: MAX_ARC_SPAN_DEGREES,
      description:
        'Signed sweep in degrees, non-zero with |span| <= 360. Angle 0 is +X and increasing angle goes toward +Z in the XZ plane about +Y; negative spans sweep the other way. |span| = 360 is a complete seam-welded loop (no caps). Zero or beyond ±360 is invalid-arc-span.',
    },
    {
      name: 'arcSegments',
      required: true,
      kind: 'integer',
      minimum: MIN_ARC_SEGMENTS,
      maximum: MAX_ARC_SEGMENTS,
      description:
        'Arc intervals along the sweep, an integer from 1 to 256; otherwise invalid-segments. A partial arc has arcSegments+1 rings; a complete 360 arc has arcSegments rings (seam welded).',
    },
    {
      name: 'tubeSegments',
      required: true,
      kind: 'integer',
      minimum: MIN_ARC_TUBE_SEGMENTS,
      maximum: MAX_ARC_TUBE_SEGMENTS,
      description:
        'Cross-section sides, an integer from 3 (triangle) to 64, wrapped closed; otherwise invalid-segments. Index 0 is the outermost (radial) point.',
    },
    {
      name: 'caps',
      required: false,
      kind: 'boolean',
      description:
        'Fan caps (centre vertex plus one triangle per cross-section edge) at each open end of a partial arc. Defaults to true; false leaves open ends. Ignored for a complete 360 loop. A non-boolean is invalid-arc-caps.',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'When true, side quads are tagged smooth and cap fans stay flat (the cylinder convention). Defaults to flat. A non-boolean is invalid-smooth-shading.',
    },
  ],
  description:
    'Creates one editable open tubular arc (a circular tube swept along an arc) as a single part with stable deterministic face ids derived from the generated part id (`part-arc-r{baseRevision}-{index}`: `-vertex-ring-{i}-{j}`, `-face-side-{i}-{j}`, cap centres/fans `-vertex-cap-start|end` / `-face-cap-start|end-{j}`). Geometry lies in the XZ plane about +Y: ring centres sit on `radius` at angle 0=+X increasing toward +Z, cross-sections lie in the radial/+Y plane. Face count is arcSegments*tubeSegments side quads plus, for a capped partial arc, 2*tubeSegments cap triangles; vertex count is (arcSegments+1)*tubeSegments plus 2 cap centres, or arcSegments*tubeSegments for a complete ±360 loop (seam welded, wrap quads, no caps). Position/rotation/scale follow add-part exactly (position required; rotation/scale/name/baseColor/parentGroupId optional). Generation is preflighted against the shared expansion budgets (faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands); over-budget input rejects with expansion-budget-exceeded on arcSegments and leaves the document unchanged. The whole arc is one undo step.',
}

/** `lathe-profile`: one editable solid of revolution about local +Y from a `(radius, height)` profile. */
export const LATHE_PROFILE_DECLARATION: EditCommandDeclaration = {
  type: 'lathe-profile',
  schemaName: 'latheProfile',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'lathe-profile' },
    { name: 'replaceExisting', required: false, kind: 'boolean', description: 'Resample the solid part at partId and its current position. Preserve transforms and animation.' },
    { name: 'bandColors', required: false, kind: 'colorList', description: 'Cycle these RGBA colors over the ordered profile bands.' },
    { name: 'copies', required: false, kind: 'integer', minimum: 1, maximum: 64, description: 'Separate solid islands in one mesh. Requires spacing when above one.' },
    { name: 'spacing', required: false, kind: 'vec3', description: 'Part-local offset per island.' },
    { name: 'heightVariation', required: false, kind: 'number', minimum: 0, maximum: 0.9, description: 'Deterministic height variation across islands, from 0 to 0.9.' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'profile',
      required: true,
      kind: 'latheProfilePointList',
      description:
        'Open polyline of {radius, height} points (2 to 64) in the (radius, height) half-plane, revolved about local +Y. Radius must be finite and >= 0; radius 0 is allowed only as the first and/or last point (an axis pole). Heights may be non-monotonic (hollow cups). Duplicate consecutive points and self-intersecting polylines reject at runtime.',
    },
    {
      name: 'segments',
      required: true,
      kind: 'integer',
      minimum: MIN_LATHE_SEGMENTS,
      maximum: MAX_LATHE_SEGMENTS,
      description:
        'Angular intervals around +Y, an integer from 3 to 256; otherwise invalid-segments. The seam is welded: each ring has exactly `segments` vertices.',
    },
    {
      name: 'closed',
      required: false,
      kind: 'boolean',
      description:
        'When true, each open end at radius > 0 is fan-capped to an axis centre vertex at (0, height, 0). Ends at a pole stay pole-closed. Defaults to false (open ends left as annular holes). A non-boolean is invalid-lathe-closure.',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'When true, band faces (including pole fans) are tagged smooth and closure caps stay flat. Defaults to flat. A non-boolean is invalid-smooth-shading.',
    },
  ],
  description:
    'Creates one editable lathed part: a `(radius, height)` profile polyline revolved about local +Y (axis through the part origin; ring vertex j at angle 2*pi*j/segments, 0 = +X toward +Z, is (r*cos, height, r*sin)) as a single part with stable deterministic ids derived from the generated part id (`part-lathe-r{baseRevision}-{index}`: `-vertex-ring-{point}-{j}`, poles `-vertex-pole-start|end`, cap centres `-vertex-cap-start|end`, faces `-face-band-{band}-{j}`, closure fans `-face-cap-start|end-{j}`). Each consecutive profile pair is a band of `segments` faces with a welded seam (no duplicated seam ring); a band at a pole end (radius 0, allowed only as the first/last point) collapses to one pole vertex with a triangle fan. Winding follows the profile direction (upward outer walls face outward, downward inner walls face the cavity); reversing the profile reverses facing. `closed` (default false) fan-caps open ends at radius > 0 to (0, height, 0); pole ends stay pole-closed. Height-equal shoulders and non-monotonic heights (hollow cups) are legal; duplicate consecutive points, interior radius-0 points, negative radii and self-intersecting profiles reject. Position/rotation/scale follow add-part exactly. Generation is preflighted against the shared expansion budgets (faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands); over-budget input rejects with expansion-budget-exceeded on segments and leaves the document unchanged. The whole lathe is one undo step.',
}

/**
 * `create-shape`: strict discriminated shape creation (D03, D04, D05, D06, D07, D08).
 * Variants are `superellipsoid`, `rounded-box`, `corner-wedge`, `capsule`,
 * `dome`, `ogive`, `frustum`, `airfoil`, `helix` and `annular-sector`; the field list is the union of the common
 * creation fields and every variant's fields, and the runtime validator
 * rejects fields that do not belong to the selected variant (flat-union
 * schema limitation: only fields required by every variant — `type`,
 * `position`, `shape` — are schema-required; per-variant presence is
 * runtime-enforced).
 */
export const CREATE_SHAPE_DECLARATION: EditCommandDeclaration = {
  type: 'create-shape',
  schemaName: 'createShape',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-shape' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'shape',
      required: true,
      kind: 'enum',
      values: CREATE_SHAPE_VALUES,
      description:
        'Strict shape discriminator. Accepted values are "superellipsoid", "rounded-box", "corner-wedge", "capsule", "dome", "ogive", "frustum", "airfoil", "helix" and "annular-sector"; any other value (or a non-string) is invalid-shape. Fields are validated against the selected variant only (a field belonging to another variant is unknown-field at runtime).',
    },
    {
      name: 'width',
      required: false,
      kind: 'number',
      description:
        'Full X extent, in model units. Finite and greater than 0; otherwise invalid-dimensions. Required at runtime for "superellipsoid", "rounded-box" and "corner-wedge"; forbidden (unknown-field) for the axial variants, "airfoil", "helix" and "annular-sector".',
    },
    {
      name: 'height',
      required: false,
      kind: 'number',
      description:
        'Full Y extent: pole-to-pole ("superellipsoid"), outline height ("rounded-box"), centred height (axial, "annular-sector"). Finite > 0 else invalid-dimensions; "capsule" needs height > bottomRadius + topRadius. Required except "corner-wedge"/"airfoil"/"helix" (forbidden there).',
    },
    {
      name: 'depth',
      required: false,
      kind: 'number',
      description:
        'Full Z extent, in model units (superellipsoid Z diameter, rounded-box extrusion length along Z, corner-wedge footprint depth). Finite and greater than 0; otherwise invalid-dimensions. Required at runtime for "superellipsoid", "rounded-box" and "corner-wedge"; forbidden (unknown-field) for the axial variants, "airfoil", "helix" and "annular-sector".',
    },
    {
      name: 'latitudeExponent',
      required: false,
      kind: 'number',
      minimum: MIN_SUPERELLIPSOID_EXPONENT,
      maximum: MAX_SUPERELLIPSOID_EXPONENT,
      description:
        'Latitude (vertical) signed-power roundness in [0.25, 4]. Defaults to 1 (a plain ellipsoid); below 1 squares the vertical silhouette off, above 1 pinches it. Non-finite or out-of-range is invalid-exponent.',
    },
    {
      name: 'longitudeExponent',
      required: false,
      kind: 'number',
      minimum: MIN_SUPERELLIPSOID_EXPONENT,
      maximum: MAX_SUPERELLIPSOID_EXPONENT,
      description:
        'Longitude (horizontal) signed-power roundness in [0.25, 4], independent of latitudeExponent. Defaults to 1; below 1 squares the horizontal silhouette off, above 1 pinches it. Non-finite or out-of-range is invalid-exponent.',
    },
    {
      name: 'segments',
      required: false,
      kind: 'integer',
      minimum: MIN_ANNULAR_SEGMENTS,
      maximum: MAX_ANNULAR_SEGMENTS,
      description:
        'Angular intervals around +Y; otherwise invalid-segments; seam wrapped by index. Runtime: "superellipsoid"/axial 3..32, "airfoil" 4..15 (chord per surface), "helix" 3..32 (section points), "annular-sector" 1..256 each <180 degrees. Shared schema union 1..256.',
    },
    {
      name: 'rings',
      required: false,
      kind: 'integer',
      minimum: MIN_SUPERELLIPSOID_RINGS,
      maximum: MAX_SUPERELLIPSOID_RINGS,
      description:
        'Latitude intervals pole-to-pole, an integer from 2 to 64; otherwise invalid-segments. There are rings-1 intermediate rings plus one shared vertex at each pole. Required at runtime for shape "superellipsoid" only.',
    },
    {
      name: 'cornerRadii',
      required: false,
      kind: 'cornerRadiusList',
      description:
        'Rounded-box corner radii: exactly four finite numbers >= 0 CCW from the bottom-left corner (BL, BR, TR, TL). Radius 0 is one sharp corner; adjacent radii beyond their shared edge reject as invalid-corner-radius. Required for "rounded-box" only.',
    },
    {
      name: 'cornerSteps',
      required: false,
      kind: 'integer',
      minimum: MIN_CORNER_STEPS,
      maximum: MAX_CORNER_STEPS,
      description:
        'Rounded-box arc intervals per rounded corner, an integer from 1 to 6; otherwise invalid-segments. Each rounded corner emits cornerSteps+1 contour points (both tangent endpoints included); the resulting loop (at most 28 points) must fit the 32-corner native face cap. Required at runtime for shape "rounded-box" only.',
    },
    {
      name: 'cornerHeights',
      required: false,
      kind: 'cornerHeightList',
      description:
        'Corner-wedge top heights above y=0: exactly four finite > 0, CCW in XZ from (-width/2,-depth/2). Malformed/<=0 is invalid-corner-height. Equal heights: planar quad top; unequal: two triangles (diagonal 0-2). "corner-wedge" only.',
    },
    {
      name: 'radius',
      required: false,
      kind: 'number',
      description:
        'Base (maximum) radius of a dome (half-ellipse base radius) or ogive (base radius where r(t)=radius*(1-t^2) meets the flat base), in model units. Finite and greater than 0; otherwise invalid-dimensions. Required at runtime for "dome" and "ogive" only. For "helix": centreline radius from +Y.',
    },
    {
      name: 'bottomRadius',
      required: false,
      kind: 'number',
      description:
        'Bottom end radius, in model units: the bottom hemispherical end radius of a "capsule" or the bottom cap radius of a "frustum". Finite and greater than 0, checked independently of topRadius; otherwise invalid-dimensions. Required at runtime for "capsule" and "frustum" only.',
    },
    {
      name: 'topRadius',
      required: false,
      kind: 'number',
      description:
        'Top end radius, in model units: the top hemispherical end radius of a "capsule" or the top cap radius of a "frustum". Finite and greater than 0, checked independently of bottomRadius; otherwise invalid-dimensions. Required at runtime for "capsule" and "frustum" only.',
    },
    {
      name: 'steps',
      required: false,
      kind: 'integer',
      minimum: MIN_AXIAL_STEPS,
      maximum: MAX_HELIX_STEPS,
      description:
        'Arc intervals per curved profile (axial 2..24, else invalid-segments): per end for "capsule", whole profile for "dome"/"ogive"; "frustum" forbids it. For "helix": centreline intervals 3..63, >=4 per turn.',
    },
    {
      name: 'chord',
      required: false,
      kind: 'number',
      description:
        'Airfoil chord length along +X from the leading edge (x=0) to the trailing edge (x=chord), in model units. Finite and greater than 0; otherwise invalid-dimensions. Required at runtime for shape "airfoil" only.',
    },
    {
      name: 'thickness',
      required: false,
      kind: 'number',
      description:
        'Airfoil maximum (centre) thickness, in model units: the full upper-to-lower distance at mid-chord. Finite and greater than 0; otherwise invalid-dimensions. Required at runtime for shape "airfoil" only.',
    },
    {
      name: 'camber',
      required: false,
      kind: 'number',
      description:
        'Signed airfoil camber, in model units: the centre-line height at mid-chord. Finite, any sign (0 is a symmetric section, positive bows toward +Y, negative toward -Y); otherwise invalid-dimensions. Required at runtime for shape "airfoil" only.',
    },
    {
      name: 'span',
      required: false,
      kind: 'number',
      description:
        'Airfoil span along +Z, centred on the origin (root ring z=-span/2, tip ring z=+span/2), in model units. Finite and greater than 0; otherwise invalid-dimensions. Required at runtime for shape "airfoil" only.',
    },
    {
      name: 'tipScale',
      required: false,
      kind: 'number',
      description:
        'Airfoil tip section scale about the local chord midpoint (chord/2, 0), applied to both x and y so tip chord, thickness and camber scale together. Finite and greater than 0 (0 rejects as invalid-dimensions); otherwise invalid-dimensions. Required at runtime for shape "airfoil" only.',
    },
    {
      name: 'pitch',
      required: false,
      kind: 'number',
      description:
        'Signed nonzero pitch; "helix" only.',
    },
    {
      name: 'turns',
      required: false,
      kind: 'number',
      description:
        'Turns > 0, fractional allowed; "helix" only.',
    },
    {
      name: 'tubeRadius',
      required: false,
      kind: 'number',
      description:
        'Circular section radius > 0; "helix" only.',
    },
    {
      name: 'innerRadius',
      required: false,
      kind: 'number',
      description:
        'Bore radius > 0 and < outerRadius; "annular-sector" only.',
    },
    {
      name: 'outerRadius',
      required: false,
      kind: 'number',
      description:
        'Outer radius > innerRadius; "annular-sector" only.',
    },
    {
      name: 'spanDegrees',
      required: false,
      kind: 'number',
      description:
        'Angular span in (0, 360] degrees; "annular-sector" only.',
    },
    {
      name: 'contour',
      required: false,
      kind: 'annularContourPointList',
      description:
        'Optional 3-32 point simple closed {radial, axial} contour for "annular-sector", normalized to the radii and height and canonicalized counter-clockwise; omitted keeps the rectangular section. See docs/edit-dsl.md for the issue codes.',
    },
    {
      name: 'recipe',
      required: false,
      kind: 'boolean',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'When true, faces are tagged smooth: every face for "superellipsoid" and "corner-wedge"; side/band faces only (caps flat) for "rounded-box", the D04 axial variants, "airfoil", "helix" and "annular-sector" (top/bottom/walls; radial caps flat). Defaults to flat. A non-boolean is invalid-smooth-shading.',
    },
  ],
  description:
    'Creates one editable parametric solid as a single part through the strict `shape` discriminator. Variants: "superellipsoid" — latitude phi in rings intervals from -90 to 90 degrees, longitude theta in segments intervals about +Y, with x = (width/2)*sp(cos phi, latitudeExponent)*sp(sin theta, longitudeExponent), z = (depth/2)*sp(cos phi, latitudeExponent)*sp(cos theta, longitudeExponent) and y = (height/2)*sp(sin phi, latitudeExponent) (sp = signed power over snapped trig; theta 0 at +Z; exponents 1 = ellipsoid); one shared vertex per pole, rings-1 rings, pole fans, quad bands, wrapped seam; counts vertices 2+(rings-1)*segments, faces rings*segments, corners segments*(4*rings-2). "rounded-box" — width x height XY outline, four cornerRadii CCW from bottom-left (radius 0 sharp; cornerSteps intervals per corner, tangent endpoints shared, overlapping radii reject), extruded along Z, centred; two contour rings, side quads, one ngon cap per end (loop ≤28); counts vertices 2*loopPoints, faces loopPoints+2, corners 6*loopPoints; zero radii = plain box. "corner-wedge" — width x depth footprint centred, rising cornerHeights (CCW in XZ from (-width/2,-depth/2)) above y=0 instead of height; planar trapezoid sides/bottom; top one quad if equal heights else two triangles (diagonal 0-2); counts vertices 8, faces 6 (equal) or 7 (unequal), corners 24 or 26. "capsule" — a +Y lathe solid centred on the origin (y in [-height/2, height/2]): hemispherical ends of independent bottomRadius/topRadius (each sampled in steps arc intervals) joined by their tangency points (residual body > 0; tangency samples emitted once); one pole per end, pole fans, quad bands, welded seam; counts follow countLatheGeometry on the compiled profile. "dome" — a half ellipse (r=radius*cos(a), y=-height/2+height*sin(a)) revolved about +Y and centred on the origin, sampled in steps intervals base-to-pole: one top pole vertex (never a zero-area closing ring) and one flat bottom cap fan with normal -Y. "ogive" — r(t)=radius*(1-t^2) at y=-height/2+t*height over steps intervals: one top pole and one flat bottom cap. "frustum" — the straight two-point lathe profile (bottomRadius,-height/2)->(topRadius,height/2): no poles, side quads and flat cap fans at both ends with distinct -Y/+Y normals (no steps field). "airfoil" — a chord x span section lofted through the shared capped loft core along +Z, span centred on the origin (root z=-span/2, tip z=+span/2): sampled in segments intervals (4..15) at x=t*chord with centre 4*camber*t*(1-t) and half-thickness 0.5*thickness*sin(pi*t); the lower and upper runs share exactly one leading-edge and one trailing-edge vertex, giving a CCW loop of 2*segments points (lower surface leading-to-trailing, upper back); tip ring scales root by tipScale about the chord midpoint; two rings, quad bands, one ngon cap per end; counts vertices 4*segments, faces 2*segments+2, corners 12*segments. "helix" — tube swept along [radius*cos a, pitch*a/(2*pi), radius*sin a]. Tori use create-arc. "annular-sector" — concentric stations about +Y, height centred, with an optional bounded simple 3..32 point {radial, axial} contour normalized to innerRadius..outerRadius and -height/2..height/2 (omitted keeps the rectangular cross-section; clockwise input is reversed; each planar contour edge sweeps a quad, an edge changing both radial and axial splits into two triangles deterministically; full spans weld the seam, partial spans close each radial end with one flat contour ngon); counts vertices P*stations and faces segments*sum(edge faces)+(full?0:2), where P is the contour point count (4 when omitted); axial/airfoil/helix/annular smoothShading tags bands only, caps flat; axial counts are the lathe-core counts. All variants wind faces outward. Part id is the optional caller-supplied partId when present, otherwise generated exactly as add-part (`part-shape-r{baseRevision}-{index}`, collision-suffixed deterministically); element ids derive from it via the generated-mesh builder (`${partId}-vN` / `${partId}-fN`). Position/rotation/scale follow add-part exactly (position required; rotation defaults identity, scale unit, names "Superellipsoid" / "Rounded Box" / "Corner Wedge" / "Capsule" / "Dome" / "Ogive" / "Frustum" / "Airfoil" / "Helix" / "Annular Sector" per variant). Generation is preflighted with arithmetic counts before anything is allocated: this command\'s faces against MAX_EXPANSION_FACES_PER_COMMAND and its parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on the variant resolution field (segments / cornerSteps / cornerHeights / steps) and leaves the document unchanged. The whole shape is one undo step.',
}

/**
 * `update-annular-recipe`: regenerate one persisted annular part in place
 * from changed declarative dimensions (VUB.4). At least one dimension
 * override is required; omitted fields keep the stored recipe value.
 */
export const UPDATE_ANNULAR_RECIPE_DECLARATION: EditCommandDeclaration = {
  type: 'update-annular-recipe',
  schemaName: 'updateAnnularRecipe',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'update-annular-recipe' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'innerRadius',
      required: false,
      kind: 'number',
      description: 'Replacement bore radius: finite, > 0 and < outerRadius.',
    },
    {
      name: 'outerRadius',
      required: false,
      kind: 'number',
      description: 'Replacement outer radius: finite, > innerRadius.',
    },
    {
      name: 'height',
      required: false,
      kind: 'number',
      description: 'Replacement full height along +Y: finite, > 0.',
    },
    {
      name: 'spanDegrees',
      required: false,
      kind: 'number',
      description: 'Replacement angular span in (0, 360] degrees.',
    },
    {
      name: 'segments',
      required: false,
      kind: 'number',
      description: 'Replacement angular intervals: safe integer 1-256, each < 180 degrees.',
    },
    {
      name: 'contour',
      required: false,
      kind: 'annularContourPointList',
      description:
        'Replacement bounded simple radial/axial cross-section normalized to the (possibly updated) radii and height. Omitted keeps the stored contour (or the rectangular section).',
    },
  ],
  atLeastOneOf: [['innerRadius'], ['outerRadius'], ['height'], ['spanDegrees'], ['segments'], ['contour']],
  description:
    'Regenerates one annular part that owns a persisted recipe, keeping the same part id, parent, transform, pivot, extras, authored animation keys and compatible face paint. The stored geometry signature and owned ids are verified first: an authored mesh edit or topology change rejects with recipe-stale before anything is rewritten, and a mapped/material face that the new topology would drop rejects with recipe-conflict. Contour input is canonicalized counter-clockwise. The resolved mesh remains the ordinary editable geometry; success advances the recipe signature. One undo step; a no-op update publishes nothing.',
}

/**
 * `update-longitudinal-loft`: regenerate one persisted parametric loft part
 * in place from changed profile parameters. At least one override is
 * required; omitted fields keep the stored recipe value. Topology-changing
 * overrides reject with corrective guidance.
 */
export const UPDATE_LONGITUDINAL_LOFT_DECLARATION: EditCommandDeclaration = {
  type: 'update-longitudinal-loft',
  schemaName: 'updateLongitudinalLoft',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'update-longitudinal-loft' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'stations',
      required: false,
      kind: 'loftStationList',
      description:
        'Replacement parametric station list with the same station count, strictly increasing at values and positive section dimensions. Topology changes (different station count) reject with corrective guidance.',
    },
    {
      name: 'segments',
      required: false,
      kind: 'integer',
      minimum: MIN_PARAMETRIC_LOFT_SEGMENTS,
      maximum: MAX_PARAMETRIC_LOFT_SEGMENTS,
      description:
        'Replacement ring point count; a changed value is an unsupported topology change and rejects with corrective guidance.',
    },
    {
      name: 'axis',
      required: false,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description: 'Replacement loft axis (x, y or z); topology-preserving.',
    },
    {
      name: 'interpolation',
      required: false,
      kind: 'enum',
      values: PARAMETRIC_LOFT_INTERPOLATION_VALUES,
      description:
        'Replacement D02 interpolation mode; topology-preserving when the resulting option combination is valid.',
    },
    {
      name: 'subdivisions',
      required: false,
      kind: 'loftSubdivisions',
      description:
        'Replacement sampled intervals per station gap; the total interval count must stay equal to the stored topology or the update rejects with corrective guidance.',
    },
    {
      name: 'caps',
      required: false,
      kind: 'boolean',
      description:
        'Replacement flat-cap flag; changing it alters cap topology and rejects with corrective guidance.',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'Replacement side shading opt-in; regenerated side faces take the requested flag while caps stay flat and paint/materials are preserved.',
    },
  ],
  atLeastOneOf: [
    ['stations'],
    ['segments'],
    ['axis'],
    ['interpolation'],
    ['subdivisions'],
    ['caps'],
    ['smoothShading'],
  ],
  description:
    'Regenerates one parametric loft part that owns a longitudinal-loft recipe, keeping the same part id, parent, transform, pivot, extras, authored animation keys and compatible face paint. The stored ownership ids and geometry signature are verified first: an authored geometry edit, manual vertex edit or topology drift rejects with recipe-stale and corrective guidance before anything is rewritten. Updating parameters supports matching topology and stable ids first: changing station count, ring segments, cap presence or total intervals rejects with corrective guidance, and a regenerated mesh whose vertex/face ids or corner structure differ rejects with recipe-conflict. Mapped/material faces that survive unchanged keep their appearance; an incompatible mapping rejects with recipe-conflict. The resolved mesh remains ordinary editable geometry; success advances the recipe signature. One undo step; a no-op update publishes nothing.',
}

/** `bake-recipe`: drop one recipe record while keeping resolved geometry. */
export const BAKE_RECIPE_DECLARATION: EditCommandDeclaration = {
  type: 'bake-recipe',
  schemaName: 'bakeRecipe',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bake-recipe' },
    { name: 'partId', required: false, kind: 'referenceId' },
    { name: 'sourceGroupId', required: false, kind: 'referenceId' },
  ],
  atLeastOneOf: [['partId'], ['sourceGroupId']],
  description:
    'Bakes (detaches) one persisted procedural recipe: the recipe record and ownership are dropped while the current resolved editable geometry, appearance, transform and keys stay exactly in place. partId names an annular-sector or longitudinal-loft recipe; sourceGroupId names a radial-assembly recipe (VUB.5) and drops that layout ownership only. Exactly one of the two fields is required (unknown-recipe otherwise). One undo step restores the recipe; bake is a no-op only when no recipe exists (which rejects).',
}

/**
 * `update-radial-assembly`: change a persisted radial assembly's district
 * count, ring radius, phase or sweep (VUB.5). Omitted fields keep the stored
 * layout; at least one override is required.
 */
export const UPDATE_RADIAL_ASSEMBLY_DECLARATION: EditCommandDeclaration = {
  type: 'update-radial-assembly',
  schemaName: 'updateRadialAssembly',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'update-radial-assembly' },
    { name: 'sourceGroupId', required: true, kind: 'referenceId' },
    {
      name: 'count',
      required: false,
      kind: 'integer',
      minimum: MIN_EXPANSION_STEPS,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
      description:
        'Replacement total ring slots (1-256). Added steps copy the current source subtree with fresh ids, paint and no keys; removed steps must be pristine (no pose edits, authored keys, geometry/paint edits or instance links) or the command rejects with the affected ids.',
    },
    {
      name: 'radius',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Replacement ring radius: the source group root is re-placed on its current bearing at this distance from the pivot, then every slot and attached spoke refits.',
    },
    {
      name: 'phaseDegrees',
      required: false,
      kind: 'number',
      description: 'Replacement initial angle offset in degrees; the included source slot is never moved by phase.',
    },
    {
      name: 'sweepDegrees',
      required: false,
      kind: 'number',
      minimum: -MAX_RADIAL_SWEEP_DEGREES,
      maximum: MAX_RADIAL_SWEEP_DEGREES,
      description: 'Replacement signed total sweep in degrees; seam and endpoint rules match radial-group-array.',
    },
  ],
  atLeastOneOf: [['count'], ['radius'], ['phaseDegrees'], ['sweepDegrees']],
  description:
    'Regenerates one persisted radial assembly from changed layout dimensions (VUB.5). The source group keeps its id and subtree; surviving slots keep their ids, independent paint/material overrides and authored keys, while pristine slots take the new bearing/radius and every attached spoke is refitted between the pivot and its district ring anchor by the shared fit-between math. Additions are copied from the current source subtree and preflighted against the shared expansion budgets; removals reject with recipe-conflict naming the affected node ids when a slot was edited, keyed, repainted, resculpted or referenced by an instance link. Planning happens on a detached document, so any failure (unknown recipe, stale ownership, ambiguous ownership, budget overrun, rebuild failure) leaves the revision untouched. One undo step; a no-op override publishes nothing.',
}

/**
 * `create-surface`: strict control-net surface creation (S01). Placement
 * follows the common creation fields; the grid is sampled rows then
 * columns with the D02 profile helpers.
 */
export const CREATE_SURFACE_DECLARATION: EditCommandDeclaration = {
  type: 'create-surface',
  schemaName: 'createSurface',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-surface' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'points',
      required: true,
      kind: 'surfaceControlGrid',
      description:
        'Rectangular control net points[u][v] of finite [x, y, z] triples in part-local space: 2-32 rows (u controls) and 2-32 columns (v controls), every row the same length. Ragged nets, malformed triples and non-finite coordinates are invalid-surface-points.',
    },
    {
      name: 'uSegments',
      required: true,
      kind: 'integer',
      minimum: MIN_SURFACE_SEGMENTS,
      maximum: MAX_SURFACE_SEGMENTS,
      description:
        'Sample intervals along U, a safe integer from 1 to 256; otherwise invalid-segments. Open U has uSegments+1 samples; wrapped U has uSegments samples (the repeated endpoint is omitted).',
    },
    {
      name: 'vSegments',
      required: true,
      kind: 'integer',
      minimum: MIN_SURFACE_SEGMENTS,
      maximum: MAX_SURFACE_SEGMENTS,
      description:
        'Sample intervals along V, a safe integer from 1 to 256; otherwise invalid-segments. Open V has vSegments+1 samples; wrapped V has vSegments samples (the repeated endpoint is omitted).',
    },
    {
      name: 'wrapU',
      required: false,
      kind: 'boolean',
      description:
        'When true, U samples join by index modulo the U sample count (one seam, no duplicated seam ring). A wrapped axis needs at least 3 controls and 3 samples; otherwise invalid-surface-wrap. Defaults to false (open, both endpoints retained). A non-boolean is invalid-surface-wrap.',
    },
    {
      name: 'wrapV',
      required: false,
      kind: 'boolean',
      description:
        'When true, V samples join by index modulo the V sample count (one seam, no duplicated seam ring). A wrapped axis needs at least 3 controls and 3 samples; otherwise invalid-surface-wrap. Defaults to false (open, both endpoints retained). A non-boolean is invalid-surface-wrap.',
    },
    {
      name: 'interpolation',
      required: false,
      kind: 'enum',
      values: SURFACE_INTERPOLATION_VALUES,
      description:
        'Sampling mode: "linear" (piecewise bilinear between controls) or "catmull-rom" (tensor-product cubic Hermite with centered-secant tangents; periodic tangents on wrapped axes). Defaults to "linear". Any other value is invalid-surface-interpolation.',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'When true, every face is tagged smooth. Defaults to flat. A non-boolean is invalid-smooth-shading.',
    },
  ],
  description:
    'Creates one editable parametric surface part by sampling a rectangular control net points[u][v] (2-32 finite triples per axis) rows then columns with the D02 profile helpers: "linear" is piecewise bilinear, "catmull-rom" is tensor-product cubic Hermite. Open axes include both endpoints (segments+1 samples, both boundary rows/columns retained); wrapped axes (wrapU/wrapV, each needing at least 3 controls and 3 samples) omit the repeated endpoint and join by index modulo the sample counts, so a wrapped sleeve has exactly one seam and no duplicated seam ring. Cells wind in increasing U then V order; planar cells stay native quads and nonplanar cells split deterministically along the first-to-third diagonal into two triangles. Counts are charged worst-case before any interpolation: samples (wrapU ? uSegments : uSegments+1) * (wrapV ? vSegments : vSegments+1), cells uSegments*vSegments, faces 2*cells, corners 6*cells. Collapsed cells (zero-length edge or near-zero area) reject as collapsed-surface-cell and reversed bow-tie cells as reversed-surface-cell on points. Part id is the optional caller-supplied partId when present, otherwise generated exactly as add-part (`part-surface-r{baseRevision}-{index}`, collision-suffixed deterministically); element ids derive from it via the generated-mesh builder (`${partId}-vN` / `${partId}-fN`). Position/rotation/scale follow add-part exactly (position required; rotation defaults identity, scale unit, name "Surface"). Generation is preflighted with worst-case arithmetic counts before anything is allocated: this command\'s worst-case faces against MAX_EXPANSION_FACES_PER_COMMAND and its parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on uSegments and leaves the document unchanged. The whole surface is one undo step.',
}

/**
 * `create-paired-control-surfaces`: build two mirrored control-surface parts
 * under owned static attachment groups (port/starboard) bound to one
 * normalized station of an editable longitudinal-loft hull. The recipe
 * recomputes only those owned mount transforms when the hull updates.
 */
export const CREATE_PAIRED_CONTROL_SURFACES_DECLARATION: EditCommandDeclaration = {
  type: 'create-paired-control-surfaces',
  schemaName: 'createPairedControlSurfaces',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-paired-control-surfaces' },
    {
      name: 'hullPartId',
      required: true,
      kind: 'referenceId',
      description:
        'Existing part that owns a persisted longitudinal-loft recipe; its sampled section at `station` positions both mount groups.',
    },
    {
      name: 'station',
      required: true,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description:
        'Normalized station in the inclusive 0..1 range along the hull loft axial span (0 = first authored station, 1 = last). Must be a finite number; station positions follow the hull interpolation mode.',
    },
    { name: 'offset', required: true, kind: 'vec3' },
    {
      name: 'mirrorAxis',
      required: false,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Hull-local mirror plane normal for the port side; defaults to the first cross-section axis perpendicular to the hull loft axis (x unless the hull axis is x, then y). Must not equal the hull loft axis.',
    },
    {
      name: 'mountingBasis',
      required: false,
      kind: 'quaternion',
      description:
        'Hull-local mounting basis rotation for the starboard mount group; the port mount uses the mirrored rotation. Defaults to identity.',
    },
    { name: 'idPrefix', required: true, kind: 'stableId' },
    { name: 'parentGroupId', required: false, kind: 'nullableReferenceId' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    {
      name: 'points',
      required: true,
      kind: 'surfaceControlGrid',
      description:
        'Rectangular starboard control net points[u][v] of finite [x, y, z] triples in part-local space: 2-32 rows and columns. The port net reflects the mirror-axis coordinate and reverses winding.',
    },
    {
      name: 'uSegments',
      required: true,
      kind: 'integer',
      minimum: MIN_SURFACE_SEGMENTS,
      maximum: MAX_SURFACE_SEGMENTS,
    },
    {
      name: 'vSegments',
      required: true,
      kind: 'integer',
      minimum: MIN_SURFACE_SEGMENTS,
      maximum: MAX_SURFACE_SEGMENTS,
    },
    { name: 'wrapU', required: false, kind: 'boolean' },
    { name: 'wrapV', required: false, kind: 'boolean' },
    {
      name: 'interpolation',
      required: false,
      kind: 'enum',
      values: SURFACE_INTERPOLATION_VALUES,
    },
    { name: 'smoothShading', required: false, kind: 'boolean' },
  ],
  description:
    'Creates a paired-control-surface assembly bound to one normalized station of an editable longitudinal-loft hull. Generates stable ids `${idPrefix}-root` (static root group), `${idPrefix}-port-mount` and `${idPrefix}-starboard-mount` (owned static attachment groups), plus `${idPrefix}-port-surface` and `${idPrefix}-starboard-surface` (resolved control-surface parts built through the S01 controlSurface builder). The hull section at the normalized station is evaluated with the hull loft interpolation; offset is hull-local with cross-section components as fractions of the sampled station half-width/half-height and the loft-axis component as metres, mirrored across mirrorAxis for port; mountingBasis is a hull-local rotation, reflected for port; mount poses compose the hull rest transform and decompose into the root space. The recipe is persisted as a paired-control-surfaces record owning the root, both mount poses and both surface part ids plus the normalized net. Hull updates through update-longitudinal-loft recompute only these owned mount transforms; descendant transforms, paint and sliding/twisting animation tracks below the mount groups survive. Unsafe keyed owned static groups, pose drift, missing children and cyclic/duplicate ownership reject before mutation. Detach with bake-recipe sourceGroupId (the root id) keeps every resolved group, part and mesh. One undo step; expansion budgets count both parts and worst-case faces.',
}

/** `sweep-profile`: one editable section swept along a bounded 3D polyline path. */
export const SWEEP_PROFILE_DECLARATION: EditCommandDeclaration = {
  type: 'sweep-profile',
  schemaName: 'sweepProfile',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'sweep-profile' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'path',
      required: true,
      kind: 'sweepPathPointList',
      description:
        'Centreline path of {x, y, z} points (2 to 64) in part-local builder space. Without pathInterpolation/steps it is a polyline with one ring at each path point; with them it is the authored control points of an open Catmull-Rom curve resampled by arc length. Duplicate consecutive points (zero-length segments) reject, as does any direction change of 175 degrees or more (an ambiguous reversal). Closed paths need at least 3 points and must not repeat the first point at the end.',
    },
    {
      name: 'pathInterpolation',
      required: false,
      kind: 'enum',
      values: SWEEP_PATH_INTERPOLATION_VALUES,
      description:
        'Path sampling mode: only "catmull-rom" (open uniform Catmull-Rom through the authored path points, resampled by arc length; endpoints exact). Must be paired with steps, and neither field may be combined with closed:true in v1. Any other value is invalid-sweep-path-interpolation.',
    },
    {
      name: 'steps',
      required: false,
      kind: 'integer',
      minimum: MIN_SPLINE_SWEEP_STEPS,
      maximum: MAX_SPLINE_SWEEP_STEPS,
      description:
        'Arc-spaced sample intervals along the Catmull-Rom path, a safe integer from 1 to 63 (steps+1 rings; 63 keeps the resampled path inside the 64-point cap). Must be paired with pathInterpolation:"catmull-rom", and neither field may be combined with closed:true in v1. Outside the range is invalid-sweep-path-steps.',
    },
    {
      name: 'section',
      required: true,
      kind: 'sweepSectionPointList',
      description:
        'Simple 2D cross-section polygon of {x, y} points (3 to 32) in (frame normal, frame binormal) coordinates. Signed-area sign defines facing: counter-clockwise (positive area) faces outward with positive signed volume; clockwise flips every facing. Duplicate consecutive points (including last == first), zero-area sections and self-intersecting polygons reject at runtime.',
    },
    {
      name: 'sectionAxis',
      required: false,
      kind: 'vec3',
      description:
        'Optional local section-axis hint: a builder-space {x, y, z} direction that the section +x (frame normal) axis points along at the FIRST ring. It is projected onto the plane perpendicular to the initial path tangent and normalized, so any along-path component is ignored; the binormal stays normal x tangent (the documented handedness) and the transported frames are unchanged from that starting basis. For example an asymmetric wing section with sectionAxis {x:1,y:0,z:0} keeps its planform +x aligned to builder +X while the lift direction follows the sweep. Omitted keeps the legacy least-aligned-world-axis normal, so existing output is byte-identical. A non-finite component (invalid-section-axis on sectionAxis.<axis>), a zero vector or a hint parallel to the initial tangent (invalid-section-axis on sectionAxis) rejects before creation.',
    },
    {
      name: 'closed',
      required: false,
      kind: 'boolean',
      description:
        'When true, the band wraps from the last ring back to the first (seam welded, caps ignored) and the parallel-transport closure twist is distributed linearly around the loop. Defaults to false (open path). A non-boolean is invalid-sweep-closure.',
    },
    {
      name: 'caps',
      required: false,
      kind: 'boolean',
      description:
        'When true (the default), each open end of an open path gets one planar ngon cap face using the ring loop (no centre vertex). Ignored for closed paths. A non-boolean is invalid-sweep-caps.',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'When true, band faces are tagged smooth and cap ngons stay flat. Defaults to flat. A non-boolean is invalid-smooth-shading.',
    },
  ],
  description:
    'Creates one editable swept part: a 2D cross-section polygon swept along a bounded 3D path as a single part with stable deterministic ids derived from the generated part id (`part-sweep-r{baseRevision}-{index}`: `-vertex-ring-{point}-{j}`, faces `-face-band-{segment}-{j}`, caps `-face-cap-start|end`). Without pathInterpolation/steps the path is the legacy polyline: one ring per path point, shared between adjacent bands, exactly as before (closed paths included). With pathInterpolation:"catmull-rom" and steps (1..63, both required together, open paths only in v1 — closed plus either field rejects with invalid-sweep-path-interpolation/invalid-sweep-path-steps), the authored points are Catmull-Rom control points resampled by arc length into steps+1 rings with the authored endpoints preserved exactly; the resampled points are re-validated (zero-length segments, zero tangents and >=175-degree reversals reject), so a straight authored path stays straight with equally spaced rings. Frames are deterministic parallel-transport frames (no Frenet frames): a ring tangent is its single segment direction at open ends or the normalized bisector of adjacent segment directions inside; the initial normal comes from the least-aligned world axis (X, Y, Z tie order) projected perpendicular to the first tangent; binormal = normal x tangent; each later frame is the shortest-arc rotation between successive tangents applied to the previous normal, re-orthonormalized against the new tangent. Closed paths distribute the end-of-loop transport mismatch (twist about the first tangent) linearly, frame i rotated by (i/n) of the mismatch, so the wrap band connects continuously with a welded seam. Band winding faces outward for a counter-clockwise section (positive signed area in (x, y), binormal = normal x tangent) and flips for clockwise sections; open capped ends are single coplanar ngon faces (start normal -tangent, end +tangent for CCW). Face count: one quad per (path segment, section edge) — path points when closed — plus 2 cap ngons for an open capped sweep; vertex count: (resampled) path points times section points. An optional sectionAxis hint replaces ONLY the initial normal: the given direction is projected perpendicular to the first tangent, normalized and used in place of the least-aligned world axis; binormal = normal x tangent is unchanged, and the same shortest-arc transport plus closed-loop twist correction carries it along the path, so caps and winding match the omitted-hint case. For example a wing with an asymmetric swept section (leading edge forward, trailing edge aft) can pin sectionAxis {x:1,y:0,z:0} so planform +x stays builder +X along an oblique path instead of flipping with the tangent. Position/rotation/scale follow add-part exactly; path and section coordinates are part-local. Generation is preflighted against the shared expansion budgets (faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands); over-budget input rejects with expansion-budget-exceeded on path and leaves the document unchanged. The whole sweep is one undo step.',
}

/** `panelize-quad`: bounded inset plates from one convex planar quad face (G05). */
export const PANELIZE_QUAD_DECLARATION: EditCommandDeclaration = {
  type: 'panelize-quad',
  schemaName: 'panelizeQuad',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'panelize-quad' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: true, kind: 'referenceId' },
    {
      name: 'groupId',
      required: true,
      kind: 'stableId',
      description:
        'Stable id for the new output group holding every plate; must be unused across parts and groups (duplicate-id). Plate ids derive as `${groupId}-plate-r{row}c{column}` and must also be unused.',
    },
    {
      name: 'groupName',
      required: false,
      kind: 'clipName',
      description: 'Display name for the output group; defaults to "Panels". Plates are named `${groupName} ${row + 1}-${column + 1}`.',
    },
    {
      name: 'rows',
      required: true,
      kind: 'integer',
      minimum: 1,
      maximum: 64,
      description: 'Plate grid rows along the quad second parameter, an integer from 1 to 64 (invalid-panel-grid).',
    },
    {
      name: 'columns',
      required: true,
      kind: 'integer',
      minimum: 1,
      maximum: 64,
      description: 'Plate grid columns along the quad first parameter, an integer from 1 to 64 (invalid-panel-grid).',
    },
    {
      name: 'gap',
      required: true,
      kind: 'number',
      minimum: 0,
      maximum: 0.5,
      description:
        'Inset gap as a fraction of each grid cell (per axis), finite in [0, 0.5): 0 makes plates tile edge-to-edge, 0.25 centers a half-size plate in its cell (invalid-panel-gap at 0.5 or above).',
    },
    {
      name: 'thickness',
      required: true,
      kind: 'number',
      minimum: 0,
      description:
        'Plate raise along the quad normal in part-local units, finite and >= 0 (invalid-panel-thickness); 0 gives flush plates.',
    },
  ],
  description:
    'Panelizes one convex planar quad face into a bounded grid of raised inset plates (G05): the source part stays byte-identical, and a new output group (parented like the source part, carrying the source part transform) holds rows×columns independent plate parts. Each plate corner is the bilinear interpolation of the quad loop inset by `gap` of its cell on every side, raised along the quad normal by `thickness` as an 8-vertex/6-face prism with the source face base colour. The source face must have exactly four corners forming a convex planar quad — warped (non-planar), non-convex or degenerate quads reject with invalid-panel-quad on faceId; impossible gaps (≥ 0.5 of a cell) reject on gap. Generation is preflighted against the shared expansion budgets before anything is created. One undo step.',
}

/** `wrap-around`: copies of one detail placed flush around a faceted cylinder (G07). */
export const WRAP_AROUND_DECLARATION: EditCommandDeclaration = {
  type: 'wrap-around',
  schemaName: 'wrapAround',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'wrap-around' },
    { name: 'detailPartId', required: true, kind: 'referenceId' },
    { name: 'cylinderPartId', required: true, kind: 'referenceId' },
    {
      name: 'idPrefix',
      required: true,
      kind: 'stableId',
      description:
        'Caller-supplied stable id base for the copies: copy k (1-based, in selected facet mesh order) is created with id `${idPrefix}-${k}`. The prefix itself is not created; any generated-id collision rejects the batch.',
    },
    {
      name: 'name',
      required: false,
      kind: 'clipName',
      description: 'Display name base for the copies; defaults to the detail part name. Copy k is named `${name} ${k}`.',
    },
    {
      name: 'startAngleDegrees',
      required: true,
      kind: 'number',
      description:
        'Angular range start around the cylinder Y axis in degrees (atan2(z, x) of facet centers, normalized into [-180, 180)); must be finite (invalid-wrap-range).',
    },
    {
      name: 'sweepDegrees',
      required: true,
      kind: 'number',
      description:
        'Angular sweep from the start angle, finite in (0, 360] degrees (invalid-wrap-range). A facet is selected when its center angle offset from the start (mod 360) is within the sweep.',
    },
    {
      name: 'axialOffset',
      required: false,
      kind: 'number',
      description:
        'Offset added to each placement along the cylinder axis (part-local +Y transformed into the copy parent space), finite; defaults to 0. invalid-wrap-range when non-finite.',
    },
  ],
  description:
    'Wraps one detail part around a faceted cylinder (G07) via the copy path: every qualifying side facet of the cylinder (corners at one radius from its Y axis, outward normal perpendicular to the axis; at least five facets sharing one radius) whose center angle falls in the sweep receives one copy of the detail (duplicate-part semantics: fresh ids, independent paint, no animation tracks, source untouched). Each copy is parented like the cylinder, its pivot placed at the facet center plus the axial offset, its local +Y aligned to the facet outward normal (shortest arc from the rotated detail up axis, detailRotation ∘ +Y, composed over the detail rotation), so details sit flush on the facets for any detail rotation. An incompatible target (fewer than five qualifying facets or inconsistent radii — a box target rejects) fails with incompatible-cylinder on cylinderPartId; locked detail or cylinder parts reject with part-locked. Copies count against the shared expansion budgets preflighted before creation. One undo step.',
}

/** `extrude-profile`: one planar outline extruded as a two-station straight sweep (G04). */
export const EXTRUDE_PROFILE_DECLARATION: EditCommandDeclaration = {
  type: 'extrude-profile',
  schemaName: 'extrudeProfile',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'extrude-profile' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'outline',
      required: true,
      kind: 'sweepSectionPointList',
      description:
        'Simple 2D outline polygon of {x, y} points (3 to 32). Signed-area sign defines facing: counter-clockwise faces outward with positive signed volume; clockwise flips every facing consistently. Duplicate consecutive points, zero-area outlines and self-intersecting outlines (bow ties) reject.',
    },
    {
      name: 'offset',
      required: true,
      kind: 'vec3',
      description:
        'Straight extrusion vector in part-local units from the outline ring to the far ring; must be finite and nonzero (invalid-extrusion-offset).',
    },
    {
      name: 'sectionAxis',
      required: false,
      kind: 'vec3',
      description:
        'Optional local section-axis hint: a builder-space {x, y, z} direction that the outline +x (frame normal) axis points along at the origin ring. It is projected onto the plane perpendicular to `offset` and normalized, so any along-offset component is ignored; the binormal stays normal x offset and caps keep the same winding. Example: with offset {x:0,y:0,z:1} the legacy frame maps outline +x to +X and +y to -Y, while sectionAxis {x:0,y:1,z:0} maps outline +x to +Y and +y to +X — use it to pin an asymmetric wing planform. Omitted keeps the legacy frame, so existing output is byte-identical. A non-finite component (invalid-section-axis on sectionAxis.<axis>), a zero vector or a hint parallel to `offset` (invalid-section-axis on sectionAxis) rejects before creation.',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'When true, band faces are tagged smooth and cap ngons stay flat. Defaults to flat. A non-boolean is invalid-smooth-shading.',
    },
  ],
  description:
    'Extrudes one planar outline as a validated two-station straight sweep (G04): the outline ring at the origin and an identical ring translated by `offset`, built by the shared sweep builder with the two-point path [origin, offset] — so winding, caps and expansion limits match `sweep-profile` exactly (for a +Z offset the outline +Y maps to world -Y under the sweep frame; with sectionAxis {x:0,y:1,z:0} the outline +x maps to +Y and +y to +X, flipping the asymmetric wing planform deterministically). The optional sectionAxis hint only replaces the initial normal (projected perpendicular to `offset`, normalized; binormal = normal x offset, caps and winding unchanged) and omitted keeps the legacy frame byte-identical. One editable capped part with deterministic ids derived from the generated part id (`part-extrude-r{baseRevision}-{index}`: `-vertex-ring-{station}-{j}`, faces `-face-band-0-{j}`, caps `-face-cap-start|end`); face count is outline points plus 2 caps, vertex count twice the outline. Self-intersecting outlines (bow ties) reject with self-intersecting-sweep-section on outline; a zero or non-finite offset rejects with invalid-extrusion-offset and a non-finite, zero or offset-parallel hint rejects with invalid-section-axis on sectionAxis. Generation is preflighted against the shared expansion budgets before creation. Position/rotation/scale follow add-part exactly. One undo step.',
}

/** `recolor-faces`: reusable bounded face selector plus one solid colour. */
export const RECOLOR_FACES_DECLARATION: EditCommandDeclaration = {
  type: 'recolor-faces',
  schemaName: 'recolorFaces',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'recolor-faces' },
    {
      name: 'selector',
      required: true,
      kind: 'faceSelector',
      description:
        'Bounded face selection: either an explicit faceIds list (1..4096 stored ids, no duplicates) XOR scope/filter fields — groupId or partId (mutually exclusive), includeDescendants (group scope only, default false), faceIndexRange {start, end?} (inclusive per-part mesh-order indices), orientation {axis, sign} (dominant local-normal axis). All provided scoped criteria AND-intersect; an empty selector object selects every face. Unknown fields inside the selector reject.',
    },
    { name: 'color', required: true, kind: 'color' },
  ],
  description:
    'Recolours every selected face in one atomic command with fill-face/set-part per-face semantics: solid faces take the colour as baseColor; mapped faces are filled exactly like fill-face (texels inside the face UV polygon clipped to its slot, baseColor untouched; no slot is ever allocated). Resolution is bounded (at most 4096 matched faces, face-selector-too-large) and preflighted: unknown explicit faces (unknown-face), unknown scopes (unknown-group/unknown-part) and any locked matched part (part-locked) reject the whole batch untouched. An empty scope match is a successful no-op. The whole recolor is one undo step.',
}

/** C1 simultaneous lookup over eligible original solid colors. */
export const REMAP_SOLID_PALETTE_DECLARATION: EditCommandDeclaration = {
  type: 'remap-solid-palette',
  schemaName: 'remapSolidPalette',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'remap-solid-palette' },
    { name: 'selector', required: true, kind: 'paletteSelector', description: 'One stored part selector, optionally restricted by an inclusive faceIndexRange.' },
    { name: 'mappings', required: true, kind: 'paletteMappingList', description: '1-64 exact opaque RGBA {from,to} mappings, applied simultaneously to original face colors.' },
  ],
  description: 'Atomically remaps only eligible unmapped, unbound opaque solid faces. Mapped, alpha and material-bound faces are protected and counted. No client face ids or texture allocation.',
}

/**
 * `paint-gradient`: per-face faceted gradient over a bounded face selector.
 * Parameter space (part-local, per part): each matched face's centroid
 * (arithmetic mean of its corner positions in part-local mesh space) is
 * projected onto the normalized `direction`; within each part
 * `u = (proj - min) / (max - min)` over that part's matched faces only
 * (zero extent, including a single face, gives `u = 0.5`). Normalization
 * is per part, so adjacent parts can seam at the boundary. Colour at `u`
 * is piecewise-linear between stops (straight RGBA channels, `Math.round`
 * per channel), clamped to the first/last stop outside their offsets.
 * Per-face semantics are exactly recolor-faces: solid faces take the
 * colour as baseColor with no allocation; mapped faces are filled flat
 * (one colour per face, clipped to the slot) exactly like fill-face.
 */
export const PAINT_GRADIENT_DECLARATION: EditCommandDeclaration = {
  type: 'paint-gradient',
  schemaName: 'paintGradient',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'paint-gradient' },
    {
      name: 'selector',
      required: true,
      kind: 'faceSelector',
      description:
        'Bounded face selection, exactly as recolor-faces: explicit faceIds XOR scope/filter fields (groupId/partId, includeDescendants, faceIndexRange, orientation).',
    },
    {
      name: 'direction',
      required: true,
      kind: 'vec3',
      description:
        'Part-local gradient axis; normalized in code. A zero or non-finite direction rejects (invalid-gradient-direction / invalid-transform). Reversing it maps u to 1-u exactly.',
    },
    {
      name: 'stops',
      required: true,
      kind: 'gradientStopList',
      description:
        '2..32 exact {offset, color} stops: finite offsets in [0,1], strictly increasing. Colour at u is piecewise-linear per straight RGBA channel with Math.round per channel, clamped to the end stops outside [first,last] offsets.',
    },
  ],
  description:
    'Paints a per-face faceted gradient over the selected faces in one atomic command. Each face centroid (part-local) projects onto the normalized direction and is normalized per part to u in [0,1] (zero extent gives u=0.5; per-part normalization means parts can seam at their boundary). Colours interpolate piecewise-linearly between stops (Math.round per channel, clamped outside the end offsets). Applied with exact recolor-faces per-face semantics: solid faces take baseColor (no allocation), mapped faces fill flat clipped to their slot with baseColor untouched. Bounded (at most 4096 matched faces, face-selector-too-large) and preflighted (unknown faces/scopes, locks, missing textures, missing centroid vertices reject the whole batch untouched; no partial paint). Empty matches and already-that-colour faces are no-ops. One undo step.',
}

/**
 * `paint-stripes`: repeating flat bands over a bounded face selector, in
 * the same per-part part-local parameter space as `paint-gradient`.
 * `stripeIndex = floor((u + phase) / period) mod colors.length` with
 * `period` in (0,1] (u units) and `phase` in [0,1) defaulting to 0; a
 * value landing exactly on a multiple of `period` takes the higher
 * stripe (floor semantics). Period 1 with phase 0 paints colors[0]
 * everywhere. Per-face application is exactly recolor-faces.
 */
export const PAINT_STRIPES_DECLARATION: EditCommandDeclaration = {
  type: 'paint-stripes',
  schemaName: 'paintStripes',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'paint-stripes' },
    {
      name: 'selector',
      required: true,
      kind: 'faceSelector',
      description:
        'Bounded face selection, exactly as recolor-faces: explicit faceIds XOR scope/filter fields (groupId/partId, includeDescendants, faceIndexRange, orientation).',
    },
    {
      name: 'direction',
      required: true,
      kind: 'vec3',
      description:
        'Part-local stripe axis, normalized in code and shared with the per-part u parameter (zero extent gives u=0.5). A zero or non-finite direction rejects.',
    },
    {
      name: 'colors',
      required: true,
      kind: 'colorList',
      description:
        '2..32 RGBA palette colours cycled by stripeIndex = floor((u+phase)/period) mod colors.length.',
    },
    {
      name: 'period',
      required: true,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description:
        'Stripe width in u units, finite and in (0,1]; period 1 with phase 0 is the degenerate single band spanning the whole closed u range, so every face (including u=1) selects colors[0]. Runtime rejects period 0, negative or over-1 values with invalid-stripe-period.',
    },
    {
      name: 'phase',
      required: false,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description:
        'Finite phase in [0,1), default 0, added to u before dividing by period. Out-of-range values reject with invalid-stripe-phase.',
    },
  ],
  description:
    'Paints repeating stripes over the selected faces in one atomic command, in the same per-part part-local parameter space as paint-gradient (centroid projected on the normalized direction, normalized per part to u in [0,1], zero extent u=0.5). stripeIndex=floor((u+phase)/period) mod colors.length; exact period multiples take the higher stripe; the degenerate period=1/phase=0 single band keeps the closed u=1 endpoint in colors[0]. Applied with exact recolor-faces per-face semantics (solid baseColor, mapped flat slot fill clipped to the UV polygon, no allocation). Bounded (4096 matched faces) and preflighted: any failure rejects the whole batch with no partial paint. Empty/already-that-colour matches are no-ops. One undo step.',
}

const MATERIAL_APPEARANCE_FIELDS: readonly EditFieldDeclaration[] = [
  {
    name: 'unlit',
    required: false,
    kind: 'nullableBoolean',
    description: 'Unlit binding (M1): true stores unlit, false/null stores absent on create and clears on update.',
  },
  {
    name: 'emissive',
    required: false,
    kind: 'nullableLinearTriple',
    description: 'Linear emissive RGB triple, finite components in [0,1] (M2); null/black stores absent.',
  },
  {
    name: 'emissiveStrength',
    required: false,
    kind: 'nullableEmissiveStrength',
    description: 'Emission strength multiplier (M05), finite in [0,32]; absent defaults to implicit 1 (legacy emission). Null clears on update. Nonzero strength on an unlit material rejects invalid-material-appearance.',
  },
  {
    name: 'mapTint',
    required: false,
    kind: 'nullableLinearTriple',
    description: 'Linear RGB map tint, finite components in [0,1] (M3); null/identity stores absent.',
  },
  {
    name: 'alphaMode',
    required: false,
    kind: 'nullableAlphaMode',
    description: 'Explicit alpha mode OPAQUE/MASK/BLEND (M4); null means unspecified (legacy).',
  },
  {
    name: 'alphaCutoff',
    required: false,
    kind: 'nullableAlphaCutoff',
    description: 'Finite nonnegative MASK cutoff (M4); only valid with resulting alphaMode MASK. Null clears.',
  },
  {
    name: 'metallic',
    required: false,
    kind: 'nullableUnitScalar',
    description: 'Physical metallic factor (M02), finite in [0,1]; absent defaults to matte 0. Null clears on update.',
  },
  {
    name: 'roughness',
    required: false,
    kind: 'nullableUnitScalar',
    description: 'Physical roughness factor (M02), finite in [0,1]; absent defaults to matte 1. Null clears on update.',
  },
  {
    name: 'doubleSided',
    required: false,
    kind: 'nullableBoolean',
    description: 'Explicit sidedness (M12): true/false stored verbatim (including false); null/absent means unspecified legacy side handling. Null clears on update.',
  },
]

/** `create-material`: new stable material id, display name and solid colour. */
export const CREATE_MATERIAL_DECLARATION: EditCommandDeclaration = {
  type: 'create-material',
  schemaName: 'createMaterial',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-material' },
    { name: 'materialId', required: true, kind: 'stableId' },
    { name: 'name', required: true, kind: 'clipName' },
    { name: 'color', required: true, kind: 'color' },
    ...MATERIAL_APPEARANCE_FIELDS,
  ],
  description:
    'Creates one named reusable material with a caller-supplied stable id and optional appearance fields (unlit/emissive/mapTint/alphaMode/alphaCutoff). Updating the material later recolours every face assigned to it. A duplicate material id rejects with duplicate-material; unlit+emissive or a cutoff without MASK rejects with invalid-material-appearance. Optional metallic/roughness unit scalars (M02, finite in [0,1]) store physical factors; absent keeps matte defaults (metallic 0, roughness 1). Optional emissiveStrength (M05, finite in [0,32]) multiplies lit named emission; absent keeps the implicit 1, and nonzero strength with unlit rejects invalid-material-appearance.',
}

/** `update-material`: existing material plus at least one patchable field. */
export const UPDATE_MATERIAL_DECLARATION: EditCommandDeclaration = {
  type: 'update-material',
  schemaName: 'updateMaterial',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'update-material' },
    { name: 'materialId', required: true, kind: 'referenceId' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'color', required: false, kind: 'color' },
    ...MATERIAL_APPEARANCE_FIELDS,
  ],
  atLeastOneOf: [['name'], ['color'], ['unlit'], ['emissive'], ['emissiveStrength'], ['mapTint'], ['alphaMode'], ['alphaCutoff'], ['metallic'], ['roughness'], ['doubleSided']],
  description:
    'Patch one named material: rename, recolour and/or patch appearance fields (unlit/emissive/mapTint/alphaMode/alphaCutoff). Omitted fields are preserved; explicit null resets that field to absent/default. The new appearance immediately resolves on every assigned face. An unknown material id rejects with unknown-material; locked dependent parts reject with part-locked; an identical update is a no-op. Metallic/roughness patches (M02) accept finite values in [0,1]; explicit null clears to the matte default. EmissiveStrength patches (M05) accept finite values in [0,32]; explicit null clears to the implicit 1, and a resulting unlit material with nonzero strength rejects invalid-material-appearance.',
}

/** `delete-material`: remove one material; referenced materials reject. */
export const DELETE_MATERIAL_DECLARATION: EditCommandDeclaration = {
  type: 'delete-material',
  schemaName: 'deleteMaterial',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-material' },
    { name: 'materialId', required: true, kind: 'referenceId' },
  ],
  description:
    'Removes one named material. Rejects with material-in-use while any face still references it (detach those faces first) and with unknown-material for an unknown id.',
}

/** `assign-material`: bounded face selector plus an existing material id. */
export const ASSIGN_MATERIAL_DECLARATION: EditCommandDeclaration = {
  type: 'assign-material',
  schemaName: 'assignMaterial',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'assign-material' },
    {
      name: 'selector',
      required: true,
      kind: 'faceSelector',
      description:
        'Bounded face selection, exactly as recolor-faces: explicit faceIds XOR scope/filter fields (groupId/partId, includeDescendants, faceIndexRange, orientation).',
    },
    { name: 'materialId', required: true, kind: 'referenceId' },
  ],
  description:
    'Assigns one named material to every selected face (solid or mapped) in one atomic command. Bounded (at most 4096 matched faces, face-selector-too-large) and preflighted: unknown material (unknown-material), unknown faces/scopes and any locked matched part (part-locked) reject the whole batch untouched. An empty match is a successful no-op. Mapped faces keep showing their texture (texture precedence); painting a solid assigned face later detaches it. One undo step.',
}

/** `detach-material`: clear material assignments on a bounded face selector. */
export const DETACH_MATERIAL_DECLARATION: EditCommandDeclaration = {
  type: 'detach-material',
  schemaName: 'detachMaterial',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'detach-material' },
    {
      name: 'selector',
      required: true,
      kind: 'faceSelector',
      description:
        'Bounded face selection, exactly as recolor-faces: explicit faceIds XOR scope/filter fields (groupId/partId, includeDescendants, faceIndexRange, orientation).',
    },
  ],
  description:
    'Clears the named-material assignment on every selected face in one atomic command; faces without an assignment are unchanged. Bounded (at most 4096 matched faces, face-selector-too-large) and preflighted: unknown faces/scopes and any locked matched part (part-locked) reject the whole batch untouched. An empty match is a successful no-op. Detached solid faces resolve to their own baseColor again. One undo step.',
}

/** `simplify-parts`: scoped seam simplification pinned to a preview revision. */
export const SIMPLIFY_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'simplify-parts',
  schemaName: 'simplifyParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'simplify-parts' },
    { name: 'targetRatio', required: false, kind: 'number', minimum: 0, maximum: 1,
      description: 'Fraction of triangles to retain, strictly between zero and one. Requires partId and candidateDigest from simplify-job.' },
    { name: 'candidateDigest', required: false, kind: 'referenceId',
      description: 'Exact reduction candidate returned by the corresponding worker preview.' },
    {
      name: 'groupId',
      required: false,
      kind: 'referenceId',
      description:
        'Optional parent group id; direct-child parts unless includeDescendants is true. Mutually exclusive with partId.',
    },
    {
      name: 'partId',
      required: false,
      kind: 'referenceId',
      description: 'Optional exact stored part id scope. Mutually exclusive with groupId.',
    },
    {
      name: 'includeDescendants',
      required: false,
      kind: 'boolean',
      description:
        'With groupId only: true folds in descendant subgroup parts. Defaults to false; supplying it without groupId rejects.',
    },
    {
      name: 'previewRevision',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
      description:
        'Revision returned by the matching simplify-preview inspection query. Must equal the batch baseRevision (an older value rejects with stale-preview; a value ahead of baseRevision rejects with invalid-preview-revision).',
    },
  ],
  description:
    'Re-runs the editor Simplify Model seam merge (coplanar same-facing faces sharing one full clean edge, with equal solid colour, one shared affine UV map, or uniform legacy slot paint) over one scoped part set and replaces the simplified meshes in the working document, preserving part ids, names, parents, transforms, pivots and (uniform) material assignments; orphaned vertices are pruned and the earliest face in a merged region keeps its id. Scope mirrors the simplify-preview query (omit both ids for the whole scene, partId for one part, or groupId with optional includeDescendants), bounded at 512 scoped parts. STRICT: if any scoped part classifies as skipped in the re-derived preview (hidden, locked, conflicting per-face material assignments that a merge would collapse, or unsupported mesh), the whole batch rejects untouched naming the first skipped part and reason — narrow the scope first. Unchanged parts are left untouched and never fail the command; an all-unchanged or empty scope is a successful no-op. Simplification never deletes a part (enclosed-part hints from the geometry query are separate and are not acted on). previewRevision must equal the batch baseRevision/current revision. One undo step.',
}

/** `pack-parts`: scope packing into one editable texture sheet pinned to a preview revision. */
export const PACK_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'pack-parts',
  schemaName: 'packParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'pack-parts' },
    {
      name: 'groupId',
      required: false,
      kind: 'referenceId',
      description:
        'Optional parent group id; direct-child parts unless includeDescendants is true. Mutually exclusive with partId.',
    },
    {
      name: 'partId',
      required: false,
      kind: 'referenceId',
      description: 'Optional exact stored part id scope. Mutually exclusive with groupId.',
    },
    {
      name: 'includeDescendants',
      required: false,
      kind: 'boolean',
      description:
        'With groupId only: true folds in descendant subgroup parts. Defaults to false; supplying it without groupId rejects.',
    },
    {
      name: 'solidIslandSize',
      required: false,
      kind: 'integer',
      minimum: 2,
      maximum: 256,
      description:
        'Square side in pixels for each independent solid-colour island. Defaults to 32; retry at 16 or 8 when the sheet overflows.',
    },
    {
      name: 'gutter',
      required: false,
      kind: 'integer',
      minimum: 0,
      maximum: 8,
      description:
        'Padding in pixels around every copied region and solid island. Defaults to 1; the gutter is always replicated from region edge texels.',
    },
    {
      name: 'previewRevision',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
      description:
        'Revision returned by the matching pack-preview inspection query. Must equal the batch baseRevision (an older value rejects with stale-preview; a value ahead of baseRevision rejects with invalid-preview-revision).',
    },
  ],
  description:
    'Packs one scoped part set into one editable arbitrary-UV texture sheet without merging any geometry: part, vertex, face id and triangle order are preserved and only each face textureId/slot/UV loop changes. Mapped faces keep their exact sampled appearance (source footprint pixels are copied 1:1 with clamp-to-edge gutters and translated UVs, so touching source footprints stay shared and UV seams stay coincident); solid faces get independent projected islands with per-face slots so post-pack paint stays isolated. Textures still referenced by faces outside the scope keep exact bytes and a valid surviving owner; repacked-only records are removed. Scope mirrors pack-preview (omit both ids for the whole scene, partId for one part, or groupId with optional includeDescendants), bounded at 512 scoped parts. STRICT: any scoped part that is hidden, locked, belongs to a live linked instance, or references a texture with a locked paint layout rejects the whole batch untouched naming the first part and reason. An overflow rejects with the required sheet dimensions before any pixel buffer is allocated. previewRevision must equal the batch baseRevision/current revision. One undo step.',
}

/** `set-primitive-segments`: in-place round-primitive resolution change pinned to a preview revision. */
export const SET_PRIMITIVE_SEGMENTS_DECLARATION: EditCommandDeclaration = {
  type: 'set-primitive-segments',
  schemaName: 'setPrimitiveSegments',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-primitive-segments' },
    {
      name: 'groupId',
      required: false,
      kind: 'referenceId',
      description:
        'Optional parent group id; direct-child parts unless includeDescendants is true. Mutually exclusive with partId.',
    },
    {
      name: 'partId',
      required: false,
      kind: 'referenceId',
      description: 'Optional exact stored part id scope. Mutually exclusive with groupId.',
    },
    {
      name: 'includeDescendants',
      required: false,
      kind: 'boolean',
      description:
        'With groupId only: true folds in descendant subgroup parts. Defaults to false; supplying it without groupId rejects.',
    },
    {
      name: 'segments',
      required: true,
      kind: 'enum',
      values: ROUND_PRIMITIVE_SEGMENT_VALUES,
      description:
        'Target radial segments: 8, 16 or 32, the builder-supported set shared by cylinder, tube and sphere. Any other value rejects with invalid-segments at runtime. Missing rejects with missing-field.',
    },
    {
      name: 'previewRevision',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
      description:
        'Revision returned by the matching primitive-segments-preview inspection query. Must equal the batch baseRevision (an older value rejects with stale-preview; a value ahead of baseRevision rejects with invalid-preview-revision).',
    },
  ],
  description:
    'Changes the tessellation resolution of eligible round primitives (cylinder, tube, sphere) in place at the target segment count (8, 16 or 32), preserving part ids, names, parents, transforms, pivots, shading, animation keys and shared-rig membership; face and vertex ids are regenerated from the part id and are not preserved. Parts store no primitive descriptor, so eligibility is rebuild-recognition: the mesh must deep-equal builder output for its current parameters (geometry, topology, shading flags) with uniform solid paint (one base colour, preserved) and one uniform material assignment (reaapplied to every new face). Scope mirrors the primitive-segments-preview query (omit both ids for the whole scene, partId for one part, or groupId with optional includeDescendants), bounded at 512 scoped parts. STRICT: if any scoped part classifies as skipped in the re-derived preview (hidden, locked, mapped paint, nonuniform material or base colour, edited mesh, or a non-round primitive), the whole batch rejects untouched naming the first skipped part and reason — narrow the scope first. Parts already at the target count are untouched no-ops; an all-unchanged or empty scope is a successful no-op. previewRevision must equal the batch baseRevision/current revision. One undo step. Segment mapping per kind: cylinder radial segments change with caps staying single ngons; tube radial segments change on both walls together; sphere width segments change with latitude rings derived as segments/2-1 (the builder coupling).',
}

/** `move-vertices`: translate 1-256 distinct vertices of one part by one part-local delta. */
export const MOVE_VERTICES_DECLARATION: EditCommandDeclaration = {
  type: 'move-vertices',
  schemaName: 'moveVertices',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'move-vertices' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'vertexIds',
      required: true,
      kind: 'vertexIdList',
      description:
        'One to 256 distinct stored vertex ids, every one on the named part. Discover ids through the part-topology vertices query.',
    },
    {
      name: 'delta',
      required: true,
      kind: 'vec3',
      description:
        'Part-local { x, y, z } offset added to each selected vertex position. Components must be finite; a zero delta is a no-op (targets are still validated).',
    },
  ],
  description:
    'Moves the listed vertices of one part by one shared part-local delta through the editor translateVertices operation: a vertex shared by many faces moves once, and face loops, UVs, shading flags, paint and the part transform are preserved. The delta is in part-local mesh space, so a rotated parent or part transform does not change the local result. partId must name an existing part (a group id rejects with unknown-part); a locked part rejects with part-locked on partId. Every vertexId must exist on that part: unknown ids and ids belonging to another part reject with unknown-vertex on the offending vertexIds[i]. A changed move reports the part, the moved vertexIds in command order, and every incident face in mesh order (each once). A zero delta is a no-op. One undo step.',
}

/** `randomize-vertices`: seeded per-vertex jitter in stable vertex order (G01). */
export const RANDOMIZE_VERTICES_DECLARATION: EditCommandDeclaration = {
  type: 'randomize-vertices',
  schemaName: 'randomizeVertices',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'randomize-vertices' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'seed',
      required: true,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SCATTER_SEED,
      description:
        'Unsigned 32-bit seed for the deterministic mulberry32 stream (integer ops only; never Math.random). Equal seed and input produce identical vertex positions on every run.',
    },
    {
      name: 'amplitudes',
      required: true,
      kind: 'vec3',
      description:
        'Per-axis signed displacement bound in part-local units: each unpinned vertex moves by (2u-1)*amplitude per axis, finite and >= 0 per component (invalid-amplitude). All-zero amplitudes are a no-op after target validation.',
    },
    {
      name: 'pinnedVertexIds',
      required: false,
      kind: 'vertexIdList',
      description:
        'Optional 1-256 distinct vertex ids on the part that stay exactly fixed. Pinned vertices consume no stream draws; every other vertex draws x, y, z in stored mesh order.',
    },
  ],
  description:
    'Jitter one part\'s vertices with a repeatable seed (G01): vertices are visited in stored mesh order (stable), each unpinned vertex draws three mulberry32 samples (x, y then z) and moves by (2u-1) times the per-axis amplitude in part-local units, so displacements are bounded by the amplitudes and equal seed+input always reproduce identical positions. Pinned vertices remain exactly fixed and consume no draws. Topology, face loops, UVs, shading and paint are preserved; only positions change. partId must name an existing unlocked part (unknown-part / part-locked); pinned ids must exist on the part (unknown-vertex). A result that would collapse or invert any previously non-degenerate face rejects with collapsed-geometry and leaves the document unchanged. All-zero amplitudes are a no-op. One undo step.',
}

/** D02 interpolation modes accepted by the `taper-part` profile (M01). */
export const TAPER_PART_INTERPOLATION_VALUES = [
  'linear',
  'smooth',
  'catmull-rom',
  'bezier',
] as const

/** Authored taper profile knots per command (design B via D02; mirrors
 * `MIN/MAX_TAPER_PROFILE_KNOTS` in `src/editor/procedural/profileTaper.ts`,
 * kept dependency-free here so the generator can evaluate this module). */
export const MIN_TAPER_PROFILE_KNOTS = 2
export const MAX_TAPER_PROFILE_KNOTS = 64

/** `taper-part`: transverse taper along one axis (G02 legacy form; M01 profile form). */
export const TAPER_PART_DECLARATION: EditCommandDeclaration = {
  type: 'taper-part',
  schemaName: 'taperPart',
  atLeastOneOf: [['startFactor', 'endFactor'], ['profile']],
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'taper-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Axial direction along which the taper interpolates (part-local x, y or z). Axial coordinates are retained verbatim. Profile scale pairs follow the S02 cyclic transverse order for this axis (z: [x, y], x: [y, z], y: [z, x]).',
    },
    {
      name: 'startFactor',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Legacy form: positive transverse scale at the minimum axial extreme (finite and > 0; zero/negative/non-finite reject invalid-taper-factor). Required together with endFactor, and must not be combined with profile (invalid-taper-form).',
    },
    {
      name: 'endFactor',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Legacy form: positive transverse scale at the maximum axial extreme (finite and > 0; zero/negative/non-finite reject invalid-taper-factor). Required together with startFactor, and must not be combined with profile (invalid-taper-form).',
    },
    {
      name: 'profile',
      required: false,
      kind: 'taperProfileList',
      description:
        'Profile form (M01): 2-64 knots {t, scale: [a, b], in?, out?} at strictly increasing normalized axial positions including both endpoints 0 and 1. scale (and each bezier handle) is a finite strictly positive transverse scale pair in S02 (u, v) order for axis. Must not be combined with startFactor/endFactor (invalid-taper-form). A profile peaking inside the interval bulges the part.',
    },
    {
      name: 'interpolation',
      required: false,
      kind: 'enum',
      values: TAPER_PART_INTERPOLATION_VALUES,
      description:
        'Profile form only: D02 interpolation between profile knots (linear default, smooth, catmull-rom, bezier; bezier requires out/in handles on each gap). Without profile it rejects invalid-taper-form; other values reject invalid-taper-interpolation.',
    },
    {
      name: 'region',
      required: false,
      kind: 'taperRegion',
      description:
        'Profile form only: shared falloff region {axis, min, max, falloff?} in part-local units gating the taper by region weight (0 outside, smoothstep through each fade, 1 beyond). min < max and 0 <= falloff <= half the region span (falloff defaults to 0, selecting the inclusive interval); omission means full weight. Without profile it rejects invalid-taper-form; malformed regions reject invalid-taper-region.',
    },
  ],
  description:
    'Taper one part along an axis, in either of two forms. Legacy form (G02): startFactor + endFactor linearly interpolate one transverse scale factor between the minimum and maximum axial extremes. Profile form (M01): profile knots {t, scale: [a, b]} with a D02 interpolation (default linear) scale the two transverse axes independently — in S02 (u, v) order for the axis (z: [x, y], x: [y, z], y: [z, x]) — about the transverse bounds centres, optionally gated by a shared falloff region; a profile peaking inside the interval bulges the part. The forms must not be combined (invalid-taper-form), and interpolation/region require the profile form. Each vertex keeps its axial coordinate; an omitted region means full weight. Topology, face ids, UV correspondence and paint are preserved; only positions change. partId must name an existing unlocked part (unknown-part / part-locked); legacy factors and profile scales must be finite and positive. A result that would collapse or invert any previously non-degenerate face, evaluate to a nonpositive scale, or overflow to non-finite positions, rejects with collapsed-geometry leaving the document unchanged. Identity scales are a no-op, as is a degenerate (zero-extent) axis. One undo step.',
}

/** `bend-part`: circular-arc bend along a longitudinal axis (G03). */
export const BEND_PART_DECLARATION: EditCommandDeclaration = {
  type: 'bend-part',
  schemaName: 'bendPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bend-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Longitudinal axis bent into the arc (part-local x, y or z). Arc length along this axis is preserved.',
    },
    {
      name: 'transverseAxis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Transverse axis measured radially from the arc centerline; must differ from axis (invalid-axis). The third axis is unchanged.',
    },
    {
      name: 'angleDegrees',
      required: true,
      kind: 'number',
      minimum: -180,
      maximum: 180,
      description:
        'Signed bend angle in degrees, finite with |angle| <= 180 (invalid-bend-angle). Radius is axial extent / |angle| in radians; zero is an explicit no-op.',
    },
  ],
  description:
    'Bend one part as a circular arc (G03): the longitudinal axis becomes an arc centred on the bounds midpoint with radius = axial extent / |angle|, the transverse axis becomes radial offset from the centerline, and the third axis is unchanged. Positive angles arch both longitudinal ends toward negative transverse. Topology, face ids, UV correspondence and paint are preserved; only positions change. partId must name an existing unlocked part (unknown-part / part-locked); axes must be distinct (invalid-axis) and the angle bounded (invalid-bend-angle). A non-positive inner radius (radius not exceeding the transverse half-extent), a result that would collapse or invert any previously non-degenerate face, or a non-finite result rejects with collapsed-geometry leaving the document unchanged. Zero angle is a no-op returning the identical document. One undo step.',
}

/** Largest signed twist magnitude accepted by `twist-part` (design S05;
 * mirrors `MAX_TWIST_ANGLE_DEGREES` in `src/editor/procedural/twistPart.ts`,
 * kept dependency-free here so the generator can evaluate this module). */
export const MAX_TWIST_ANGLE_DEGREES = 360

/** Axial interval bounds for `subdivide-part` (design M02; mirror
 * `MIN/MAX_SUBDIVIDE_SEGMENTS` in
 * `src/editor/procedural/subdividePart.ts`, kept dependency-free here
 * so the generator can evaluate this module). */
export const MIN_SUBDIVIDE_SEGMENTS = 2
export const MAX_SUBDIVIDE_SEGMENTS = 64

/** Loop-size bounds for `bridge-loops` (design M08; mirror
 * `MIN/MAX_BRIDGE_LOOP` in `src/editor/procedural/bridgeLoops.ts`). */
export const MIN_BRIDGE_LOOP = 3
export const MAX_BRIDGE_LOOP = 32

/** `subdivide-part`: slice a straight extrusion at shared axial planes (M02). */
export const SUBDIVIDE_PART_DECLARATION: EditCommandDeclaration = {
  type: 'subdivide-part',
  schemaName: 'subdividePart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'subdivide-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Axial direction of the straight extrusion (part-local x, y or z). Walls are sliced at uniform planes perpendicular to this axis between the part bounds extremes.',
    },
    {
      name: 'segments',
      required: true,
      kind: 'integer',
      minimum: MIN_SUBDIVIDE_SEGMENTS,
      maximum: MAX_SUBDIVIDE_SEGMENTS,
      description:
        'Number of axial intervals each wall is sliced into, a safe integer in 2..64 (invalid-segments). Each distinct axial edge gains segments-1 inserted vertices, shared by every neighbouring strip.',
    },
  ],
  description:
    'Subdivide a straight extrusion at shared axial planes (M02): the part must be a straight prism along axis — planar convex quad walls with two vertices on each opposing end plane and axial edges parallel to the axis, optional planar end caps on either end plane, and no vertex between the end planes (no existing intermediate rings). Each wall is rebuilt as `segments` ordered strips at uniform axial planes (segments 2..64); the cut on each distinct axial edge is created once and reused by every neighbouring strip, so adjacent walls share inserted vertices and never crack (a capped box at 8 segments gives 36 vertices and 34 faces). The first strip of each wall retains the source face id; later strips get deterministic collision-safe `${faceId}-sub-${n}` ids and inserted vertices `${loVertexId}-sub-${k}` ids. Mapped UVs interpolate per face edge between the axial partners in that face (a shared vertex keeps distinct UVs across a painted seam); texture slot, material binding and appearance carry to every strip. End caps and original vertices are retained unchanged. Full replacement counts are preflighted against the generated-mesh caps (8192 vertices, 4096 faces, 16384 corners) and the batch expansion ledger before anything is built; over-budget rejects with expansion-budget-exceeded on segments. Unsupported meshes (tapered, nonplanar or non-convex walls, intermediate rings, triangle walls, nonmanifold edges, unreferenced vertices) reject with unsupported-geometry on partId leaving the document unchanged. partId must name an existing unlocked part (unknown-part / part-locked). The command is previewable (previewBatch). One undo step; affected reports the part, inserted vertices in creation order and rebuilt strip faces in output order.',
}

/** `shell-part`: give a planar sheet a closed thin-solid thickness (M06). */
export const SHELL_PART_DECLARATION: EditCommandDeclaration = {
  type: 'shell-part',
  schemaName: 'shellPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'shell-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'thickness',
      required: true,
      kind: 'number',
      description:
        'Solid thickness in part-local units, a finite number strictly greater than zero (invalid-thickness): the inner copy sits this far inward, against the sheet normal, from the front surface.',
    },
  ],
  description:
    'Shell a planar sheet into a closed thin solid (M06): the part must be a single connected, consistently wound planar sheet of solid faces with one simple convex boundary cycle — a flat plate qualifies, as does a triangulated panel. Front faces keep their ids and objects; one inner vertex per original vertex is offset inward (against the sheet normal) by thickness, every face gains a reversed inner copy on those vertices, and rim quads bridge only the boundary edges, so the result is a closed solid (a 2x1 plate at thickness 0.25 gives 8 vertices and 6 faces with positive signed volume 0.5). Inner and rim faces copy their source face appearance (rim faces take the appearance of the face owning their boundary edge), so the rim is a deterministic solid; mapped faces reject unsupported-geometry on partId, as do nonplanar sheets, holes (more than one boundary cycle), concave boundaries, duplicate directed edges, disconnected or closed parts. Inner vertices are `${vertexId}-shell`, inner faces `${faceId}-shell` and rim faces `${fromVertexId}-shell-${toVertexId}`, claimed collision-safely against document-wide ids. Full replacement counts (duplicated surface plus perimeter) preflight the generated-mesh caps (8192 vertices, 4096 faces, 16384 corners) and the batch expansion ledger before anything is built; over-budget rejects with expansion-budget-exceeded on thickness. partId must name an existing unlocked part (unknown-part / part-locked). The command is previewable (previewBatch). One undo step; affected reports the part, inner vertices in stored order and generated faces (inner copies, then rim bridges) in output order.',
}

/** `conform-part`: project one part onto a different target along a signed source-local axis (M07). */
export const CONFORM_PART_DECLARATION: EditCommandDeclaration = {
  type: 'conform-part',
  schemaName: 'conformPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'conform-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'targetPartId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Source-local ray axis (x, y or z; invalid-axis). Each source vertex casts along this axis toward the target; transverse coordinates stay verbatim.',
    },
    {
      name: 'direction',
      required: true,
      kind: 'integer',
      minimum: -1,
      maximum: 1,
      description:
        'Ray sign along axis: exactly 1 (toward positive axis) or -1 (invalid-direction). The schema bounds it to -1..1; 0 rejects at runtime.',
    },
    {
      name: 'maxDistance',
      required: true,
      kind: 'number',
      description:
        'Maximum hit distance in source-local units, finite and strictly greater than 0 (invalid-max-distance). The nearest hit wins; a farther nearest hit rejects.',
    },
    {
      name: 'normalOffset',
      required: false,
      kind: 'number',
      description:
        'Optional signed offset in source-local units along the hit triangle normal, applied after the axis move (G4). Finite; invalid values reject invalid-normal-offset.',
    },
    {
      name: 'frontFacingOnly',
      required: false,
      kind: 'boolean',
      description:
        'Optional: when true, a nearer or tied back-facing hit within maxDistance rejects back-facing-hit instead of conforming through it (G4).',
    },
    {
      name: 'anchorTriangleIndex',
      required: false,
      kind: 'integer',
      minimum: 0,
      description:
        'Optional index of the target triangle that must be the hit; a hit on any other triangle rejects anchor-changed (G4). Non-negative safe integer.',
    },
  ],
  description:
    'Conform one part onto a different target part along a signed source-local axis (M07): target triangles are transformed through the relative world matrix into source space (source and target may sit in different transformed groups), and every source vertex moves along axis x direction to its closest nonnegative hit within maxDistance, breaking ties by stored target face order then triangle order. partId (source) and targetPartId must name distinct existing parts (unknown-part; invalid-target when equal); the source must be unlocked (part-locked), the target is read-only and never modified. Singular source or target world transforms reject singular-transform; search work source vertices x target triangles preflights the cumulative 32768 modifier-work cap (expansion-budget-exceeded on targetPartId) before any ray runs. Any missed vertex (no hit, or nearest hit beyond maxDistance) rejects no-hit on targetPartId with positions and paint untouched. Topology, face ids, UVs, paint, materials, transforms, pivots and parents are preserved; only source part-local positions change, and a collapsed/inverted face rejects collapsed-geometry on maxDistance. One undo step; previewable.',
}

/** `bridge-loops`: join two open boundary loops in one part with solid strips (M08). */
export const BRIDGE_LOOPS_DECLARATION: EditCommandDeclaration = {
  type: 'bridge-loops',
  schemaName: 'bridgeLoops',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bridge-loops' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'loopA',
      required: true,
      kind: 'bridgeLoopIdList',
      description:
        'Ordered vertex ids of the first open boundary cycle (3-32 distinct ids on the part). Correspondence is index-wise: loopA[i] stitches to loopB[i].',
    },
    {
      name: 'loopB',
      required: true,
      kind: 'bridgeLoopIdList',
      description:
        'Ordered vertex ids of the second open boundary cycle, equal in length to loopA, disjoint from it, and traversed in the opposite boundary sense (one loop follows its adjacent face walks, the other opposes them).',
    },
    {
      name: 'baseColor',
      required: false,
      kind: 'color',
      description:
        'Optional solid RGBA colour for the new bridge faces; omitted inherits the colour of the face owning the first loopA edge.',
    },
  ],
  description:
    'Bridge two open boundary loops within one part (M08): loopA and loopB are ordered equal-length (3-32) disjoint vertex-id cycles on the part, paired index-wise, traversing their boundaries in opposite senses (wrong-direction otherwise). Every cyclic edge must be an open boundary edge incident to exactly one face and every loop vertex must touch exactly two boundary edges; closed/shared loops, occupied stitch edges, nonmanifold input, coincident corners and collapsed or reversed strips reject before anything is built. Existing faces, vertices and adjacent paint are preserved verbatim; one solid strip per pair is appended (planar quads kept, warped quads split along the first-to-third diagonal corners 0-2), walking each boundary edge opposite its existing face so adjacent winding never flips. Bridge ids are `${loopA[i]}-bridge-${loopB[i]}` (split second triangles `${base}-b`), claimed collision-safely. Replacement counts preflight the generated-mesh caps (8192/4096/16384) and the batch ledger (expansion-budget-exceeded on loopA). partId must name an existing unlocked part (unknown-part/part-locked). Previewable; one undo step; affected reports the part and bridge faces.',
}

/** `twist-part`: rotate transverse planes about an axis with bounded local falloff (S05). */
export const TWIST_PART_DECLARATION: EditCommandDeclaration = {
  type: 'twist-part',
  schemaName: 'twistPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'twist-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Axial direction the part twists about (part-local x, y or z). Each vertex keeps its axial coordinate; the twist amount grows linearly with its normalized axial position over the part bounds extremes (0 at the minimum extreme, full angle at the maximum extreme).',
    },
    {
      name: 'angleDegrees',
      required: true,
      kind: 'number',
      minimum: -MAX_TWIST_ANGLE_DEGREES,
      maximum: MAX_TWIST_ANGLE_DEGREES,
      description:
        'Signed total twist in degrees, finite with |angle| <= 360 (invalid-twist-angle). Positive rotation is right-handed about the positive axis direction. Zero is an explicit no-op.',
    },
    {
      name: 'region',
      required: false,
      kind: 'taperRegion',
      description:
        'Optional shared falloff region {axis, min, max, falloff?} in part-local units gating the twist by region weight (0 outside, smoothstep through each fade, 1 beyond): the effective angle at a vertex is angleDegrees * normalized axial position * region weight. min < max and 0 <= falloff <= half the region span (falloff defaults to 0, selecting the inclusive interval); omission means full weight. Malformed regions reject invalid-twist-region.',
    },
  ],
  description:
    'Twist one part about an axis (S05): each vertex rotates in the plane transverse to axis about the transverse bounds centre by angleDegrees * normalized axial position (over the current part bounds extremes) * region weight, so the minimum-axial ring stays fixed and the maximum-axial ring takes the full signed angle. Positive angles are right-handed about the positive axis direction (in the S02 cyclic transverse order (u, v) for the axis — z: (x, y), x: (y, z), y: (z, x) — u\' = u cos - v sin, v\' = u sin + v cos). The optional shared falloff region {axis, min, max, falloff?} gates the angle by smoothstep weights (0 outside, 1 beyond the fade); omission means full weight. Axial coordinates, topology, face ids, UV corner order, paint and materials are preserved; only positions change. partId must name an existing unlocked part (unknown-part / part-locked); the angle must be finite with |angle| <= 360 (invalid-twist-angle) and the region valid (invalid-twist-region). A result that would collapse or invert any previously non-degenerate face, or overflow to non-finite positions, rejects with collapsed-geometry on angleDegrees leaving the document unchanged — paint is never deleted to make a fold fit. Zero angle, a degenerate zero-extent axis and a fully pinned region are exact no-ops. One undo step.',
}

/** `shear-part`: displace one transverse axis by signed factor x distance from the axial midpoint (M03). */
export const SHEAR_PART_DECLARATION: EditCommandDeclaration = {
  type: 'shear-part',
  schemaName: 'shearPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'shear-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'axis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Axial direction (part-local x, y or z) measured from the bounds midpoint; opposite rings offset equally in opposite directions.',
    },
    {
      name: 'transverseAxis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Axis displaced by the shear (part-local x, y or z); must differ from axis (invalid-axis).',
    },
    {
      name: 'factor',
      required: true,
      kind: 'number',
      description:
        'Signed shear factor, finite (invalid-shear-factor). Delta along transverseAxis = factor x (axial - axial midpoint) x region weight. Zero is an exact no-op.',
    },
    {
      name: 'region',
      required: false,
      kind: 'taperRegion',
      description:
        'Optional shared falloff region {axis, min, max, falloff?} in part-local units gating the shear by region weight (0 outside, smoothstep through each fade, 1 beyond); min < max and 0 <= falloff <= half the region span. Malformed regions reject invalid-shear-region.',
    },
  ],
  description:
    'Shear one part (M03): each vertex moves along transverseAxis by factor * (axial coordinate - axial bounds midpoint) * region weight, so opposite rings offset equally in opposite directions and the midpoint ring stays fixed; positive factor displaces the maximum-axial side toward positive transverseAxis. The optional shared falloff region {axis, min, max, falloff?} gates the displacement (0 outside, 1 beyond the fade); omission means full weight, so a region starting at the midpoint shears only the upper section. Axes must be distinct (invalid-axis) and factor finite (invalid-shear-factor); malformed regions reject invalid-shear-region. Part-local only: topology, face ids, UVs, paint, materials, part transform, pivot and parent are preserved; only positions change. partId must name an existing unlocked part (unknown-part / part-locked). A result that would collapse or invert any previously non-degenerate face, or overflow to non-finite positions, rejects with collapsed-geometry on factor leaving the document unchanged. Zero factor, a zero-extent axis and a fully pinned region are exact no-ops. One undo step.',
}

/** Iteration bounds for `smooth-part` (design M04; mirror
 * `MIN/MAX_SMOOTH_ITERATIONS` in
 * `src/editor/procedural/smoothPart.ts`, kept dependency-free here
 * so the generator can evaluate this module). */
export const MIN_SMOOTH_ITERATIONS = 1
export const MAX_SMOOTH_ITERATIONS = 16

/** `smooth-part`: relax positions toward neighbour averages with pinned boundaries (M04). */
export const SMOOTH_PART_DECLARATION: EditCommandDeclaration = {
  type: 'smooth-part',
  schemaName: 'smoothPart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'smooth-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'iterations',
      required: true,
      kind: 'integer',
      minimum: MIN_SMOOTH_ITERATIONS,
      maximum: MAX_SMOOTH_ITERATIONS,
      description:
        'Simultaneous adjacency-average passes, a safe integer in 1..16 (invalid-smooth-iterations). Each pass reads only the previous pass buffer, so the result is storage-order independent.',
    },
    {
      name: 'strength',
      required: true,
      kind: 'number',
      minimum: 0,
      maximum: 1,
      description:
        'Relaxation strength in [0, 1] (invalid-smooth-strength): each movable vertex moves strength x region weight of the way to its neighbour average per pass. Zero is an exact no-op.',
    },
    {
      name: 'region',
      required: false,
      kind: 'taperRegion',
      description:
        'Optional shared falloff region {axis, min, max, falloff?} in part-local units gating the relaxation by region weight (0 outside, smoothstep through each fade, 1 beyond); min < max and 0 <= falloff <= half the region span. Malformed regions reject invalid-smooth-region.',
    },
  ],
  description:
    'Relax one part mesh toward neighbour averages (M04): iterations (1..16) simultaneous passes, each reading only the previous buffer, moving every movable vertex strength * region weight of the way to the average of its indexed mesh neighbours. Boundary vertices (incident to an edge used by one face) and region-pinned vertices never move but still anchor neighbours; isolated vertices stay. Topology, face ids, UVs, paint, smooth-shading flags, materials, part transform, pivot and parent are preserved; only part-local positions change and face shading stays independent. partId must name an existing unlocked part (unknown-part / part-locked); strength must be in [0, 1] (invalid-smooth-strength), iterations a safe integer in 1..16 (invalid-smooth-iterations) and the region valid (invalid-smooth-region). Arithmetic work iterations x (vertices + neighbour entries) is preflighted against the cumulative 32768 modifier-work cap shared across the batch (expansion-budget-exceeded on iterations) before anything runs. A face referencing an unknown vertex rejects invalid-topology on partId. A result that would collapse or invert any previously non-degenerate face, or overflow to non-finite positions, rejects with collapsed-geometry on strength leaving the document unchanged. Zero strength and a fully pinned/isolated mesh are exact no-ops. One undo step.',
}

/** `displace-part`: seeded relief along averaged incident unit normals (M05). */
export const DISPLACE_PART_DECLARATION: EditCommandDeclaration = {
  type: 'displace-part',
  schemaName: 'displacePart',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'displace-part' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'seed',
      required: true,
      kind: 'integer',
      minimum: 0,
      maximum: MAX_SCATTER_SEED,
      description:
        'Unsigned 32-bit mulberry32 seed (invalid-displace-seed), the randomize-vertices convention: vertices draw one sample each in stored mesh order, whatever their region weight. Equal seed and input reproduce identical positions after undo; Math.random is never used.',
    },
    {
      name: 'amplitude',
      required: true,
      kind: 'number',
      description:
        'Signed displacement bound in part-local units (invalid-displace-amplitude when nonfinite): each vertex moves amplitude x (2u-1) x region weight along its averaged unit normal, so |offset| <= |amplitude| and a negative amplitude flips the relief. Zero is an exact no-op.',
    },
    {
      name: 'region',
      required: false,
      kind: 'taperRegion',
      description:
        'Optional shared falloff region {axis, min, max, falloff?} in part-local units gating the displacement by region weight (0 outside, smoothstep through each fade, 1 beyond); min < max and 0 <= falloff <= half the region span. Malformed regions reject invalid-displace-region.',
    },
  ],
  description:
    'Displace one part along its surface normals with reproducible seeded relief (M05): each vertex moves along the averaged unit normal of its incident faces, computed from the original geometry, by amplitude * (2u-1) * region weight — one mulberry32 draw per vertex in stored order (region-pinned vertices still draw), u = draw/4294967295, so offsets are bounded by |amplitude|, follow curved surfaces instead of a fixed axis, and equal seed+input repeat exactly after undo, while different seeds differ. Negative amplitude flips every offset. This is not randomize-vertices: the direction is the surface normal, never a Cartesian jitter, and smoothShading flags are neither read nor written. Topology, face ids, UVs, paint, materials, part transform, pivot and parent are preserved; only part-local positions change. partId must name an existing unlocked part (unknown-part / part-locked); seed must be 0..4294967295 (invalid-displace-seed), amplitude finite (invalid-displace-amplitude) and region valid (invalid-displace-region). A vertex that would move but has no unambiguous averaged normal (isolated, degenerate-only or cancelling incident faces) rejects ambiguous-normal on partId; a face referencing an unknown vertex rejects invalid-topology on partId. A result that would collapse/invert a previously non-degenerate face or overflow to non-finite positions rejects collapsed-geometry on amplitude leaving the document unchanged. Zero amplitude and an empty part are exact no-ops. One undo step; previewable.',
}

/** `pull-face`: extrude one face along its outward normal, preserving cap paint. */
export const PULL_FACE_DECLARATION: EditCommandDeclaration = {
  type: 'pull-face',
  schemaName: 'pullFace',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'pull-face' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: true, kind: 'referenceId' },
    {
      name: 'distance',
      required: true,
      kind: 'number',
      description:
        'Finite nonzero part-local pull distance along the face outward normal; the kernel requires a positive value. Zero or non-finite is invalid-distance at shape validation; a negative value rejects with invalid-distance at planning.',
    },
  ],
  description:
    'Pulls one face along its outward normal through the editor pullFaceWithUvs operation (explicit pull only, no neighbouring auto-join): the cap keeps its id, colour, texture, UVs and slot, each perimeter edge gains a new outward-wound side quad with its own allocated paint region, and the original corners stay for neighbouring faces. partId must name an existing part (a group id rejects with unknown-part) and must be unlocked (part-locked); faceId must name a face on that part (unknown-face, with a distinct message for a face owned by another part). Degenerate or otherwise ineligible geometry rejects with unsupported-geometry, and a side-paint allocation failure rejects with paint-allocation-failed, both leaving the batch unapplied. A changed pull reports the part, the cap and new side face ids, the new cap vertex ids and any touched texture ids. One undo step.',
}

/** `inset-face`: shrink one face to its centre, preserving paint along the borders. */
export const INSET_FACE_DECLARATION: EditCommandDeclaration = {
  type: 'inset-face',
  schemaName: 'insetFace',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'inset-face' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: true, kind: 'referenceId' },
  ],
  description:
    'Insets one face at the editor fixed INSET_FACE_SCALE (0.75) through the paint-preserving insetFaceWithPaint operation: the centre keeps the requested face id (and, for a shared-atlas mapped face, its texture, slot and paint with UVs cropped by the same factor), each perimeter edge gains a border quad with its own allocated paint region sampled from the original mapping, and the original outer corners stay for neighbouring faces. Unmapped faces are remapped by allocation. partId must name an existing part (a group id rejects with unknown-part) and must be unlocked (part-locked); faceId must name a face on that part (unknown-face, with a distinct message for a face owned by another part). Non-convex, nonplanar or degenerate faces and unsupported (legacy or imported) paint mappings reject with unsupported-geometry; a full atlas or allocation failure rejects with paint-allocation-failed, both leaving the batch unapplied. A changed inset reports affected.faceIds with the centre id first, then the border ids in loop order, plus the centre vertex ids and any touched texture ids, so the centre id can be consumed directly by a later pull-face revision. One undo step.',
}

/** `align-parts`: match world-bounds centres on one axis to an explicit anchor part. */
export const ALIGN_PARTS_DECLARATION: EditCommandDeclaration = {
  type: 'align-parts',
  schemaName: 'alignParts',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'align-parts' },
    {
      name: 'partIds',
      required: true,
      kind: 'alignPartIdList',
      description:
        'Two to 64 distinct stored part ids to align, including the anchor. Group ids reject with unknown-part at the offending index.',
    },
    {
      name: 'anchorId',
      required: true,
      kind: 'referenceId',
      description:
        'The part that stays put; must be one of partIds (invalid-part-ids on anchorId otherwise). Its world-bounds centre on axis is the target.',
    },
    {
      name: 'axis',
      required: true,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'World axis whose bounds-centre coordinate is matched to the anchor: x, y or z. The other two world coordinates are unchanged.',
    },
  ],
  description:
    'Aligns the listed parts so each world-bounds centre coordinate on axis matches the anchor part\'s, through the editor alignPartsToAnchor operation: only that one world coordinate moves, and rotations, scales, pivots and the anchor record are preserved (local positions are recomputed through each part\'s parent chain, so rotated or non-uniformly scaled parents translate exactly). Every listed part — anchor included — must exist and be editable: unknown or group ids reject with unknown-part, locked parts with part-locked and hidden parts with part-hidden, each on the offending partIds[i], mirroring the editor align action. A part whose parent transform is singular rejects with singular-parent. Keyed parts align at rest like transform-part (clips are preserved). Vertex-less parts contribute no bounds and are skipped, following the kernel. Already-aligned sets are no-ops. A changed alignment reports only the moved part ids (never the anchor). One undo step.',
}

/** `set-dimensions`: exact part-local lengths per axis via local scale. */
/** `loft-profile`: tapered body through corresponding CCW profile rings at increasing z. */
export const LOFT_PROFILE_DECLARATION: EditCommandDeclaration = {
  type: 'loft-profile',
  schemaName: 'loftProfile',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'loft-profile' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'profileMode',
      required: false,
      kind: 'enum',
      values: [...PARAMETRIC_LOFT_PROFILE_MODE_VALUES, ...OUTLINE_LOFT_PROFILE_MODE_VALUES],
      description:
        'Station variant discriminator. Absent keeps the legacy explicit {z, points} stations exactly. "parametric" selects the S02 parametric stations ({at, width, ...}) interpolated along the loft; "outline" selects the S03 outline stations ({at, shape, ...}: custom CCW outlines or rounded rectangles) with explicit capStart/capEnd ends. The mode fields (axis, segments, interpolation, subdivisions) require "parametric" or "outline"; capStart/capEnd require "outline". Any other value, or mode fields without a mode, is invalid-loft-profile-mode.',
    },
    {
      name: 'axis',
      required: false,
      kind: 'enum',
      values: EDIT_AXIS_VALUES,
      description:
        'Parametric/outline loft direction: section coordinates (u, v, at) map to (u, v, at) for z (the default), (at, u, v) for x and (v, at, u) for y. Parametric or outline mode only; any other value is invalid-loft-axis.',
    },
    {
      name: 'segments',
      required: false,
      kind: 'integer',
      minimum: MIN_PARAMETRIC_LOFT_SEGMENTS,
      maximum: MAX_PARAMETRIC_LOFT_SEGMENTS,
      description:
        'Parametric/outline mode only (required there): ring points per sampled ring, a safe integer from 3 to 32; otherwise invalid-segments. In outline mode with rounded-rectangle stations the count must additionally be divisible by 4 (equal samples per corner); all-custom outline lofts accept any count in range.',
    },
    {
      name: 'interpolation',
      required: false,
      kind: 'enum',
      values: PARAMETRIC_LOFT_INTERPOLATION_VALUES,
      description:
        'Parametric/outline mode only: D02 interpolation of corresponding section points across stations — "linear" (the default), "smooth" (3u^2-2u^3 per interval), "catmull-rom" (cubic Hermite with centered secants) or "bezier" (cubic Bernstein from each station out section and the next station in section; both handles are required on every gap). Outline mode accepts only linear/smooth/catmull-rom (no bézier outline handles in v1). Any other value is invalid-loft-interpolation.',
    },
    {
      name: 'subdivisions',
      required: false,
      kind: 'loftSubdivisions',
      description:
        'Parametric/outline mode only: sampled intervals per station gap — one positive integer applied to every gap, or one positive integer per gap (unequal counts allowed; the list length must equal stations-1). Defaults to 1. Total intervals across the loft must be 1-256. Non-integers, nonpositive counts, wrong-length lists and totals over 256 are invalid-loft-subdivisions. Sampled rings (intervals+1) are generated lawfully without raising the legacy 32-station explicit limit.',
    },
    {
      name: 'stations',
      required: true,
      kind: 'loftStationList',
      description:
        'Two to 32 stations, in exactly one of the variants selected by profileMode. Legacy (default): {z, points} in part-local builder space, z strictly increasing; each points list is a simple counter-clockwise polygon of 3 to 32 {x, y} points, and every station carries the same point count (no resampling). Duplicate consecutive points (including last == first), zero-area sections, clockwise sections and self-intersecting polygons reject at runtime. Parametric (profileMode "parametric"): {at, width, ...} sections with at strictly increasing, full width and either height or upperHeight+lowerHeight (finite, greater than 0), optional shape ("ellipse" exponent 1, or "superellipse"), exponent in [0.25, 4] (default 1), offsetX/offsetY and rotationDegrees (degrees, in the section plane after loop sampling), plus bezier-only in/out control sections carrying the same cross-section fields excluding at and nested handles. Outline (profileMode "outline", S03): {at, shape, ...} records with at strictly increasing; shape "custom" carries points (a simple CCW polygon of 3-32 {x, y} points, perimeter-resampled to segments starting at authored point 0), shape "rounded-rectangle" carries width/height (> 0), exactly four cornerRadii >= 0 CCW from the bottom-left corner (BL, BR, TR, TL; adjacent radii overlapping an edge reject; radius 0 is one sharp corner) plus optional offsetX/offsetY/rotationDegrees; cross-shape fields reject. Mixed legacy/parametric/outline records, clockwise or non-simple custom outlines, nonpositive authored dimensions, bad radii and bad exponents reject at runtime; interpolated dimensions are checked again after sampling.',
    },
    {
      name: 'caps',
      required: false,
      kind: 'boolean',
      description:
        'When true (the default), each end station gets one planar ngon cap face using the ring loop (no centre vertex; parametric caps are flat even when smoothShading is on). False leaves open ends. A non-boolean is invalid-loft-caps. Outline mode rejects caps entirely (use capStart/capEnd); legacy/parametric modes reject capStart/capEnd — supplying both forms is an invalid-loft-cap override.',
    },
    {
      name: 'recipe',
      required: false,
      kind: 'boolean',
    },
    {
      name: 'capStart',
      required: false,
      kind: 'loftCap',
      description:
        'Outline mode only (S03): start end treatment — "flat" (the default: a centre-vertex fan in the end plane, reversed against the axis), "open" (no cap), {type: "point", depth} (one pole vertex at the start ring centroid, depth outward along the end axis), or {type: "round", depth, steps} (quarter-ellipse rings scaled about the centroid, steps an integer 2-8, terminating in one shared pole; no duplicate pole vertices). Depths are finite and greater than 0, normalized outward on every axis (start pole at at0 - depth). Malformed values are invalid-loft-cap on capStart (or capStart.depth/capStart.steps/capStart.type).',
    },
    {
      name: 'capEnd',
      required: false,
      kind: 'loftCap',
      description:
        'Outline mode only (S03): end treatment, mirroring capStart — "flat" (the default: centre-vertex fan in ring order), "open", {type: "point", depth} (pole at atLast + depth), or {type: "round", depth, steps} (integer steps 2-8, one shared pole). Malformed values are invalid-loft-cap on capEnd (or its sub-fields).',
    },
    {
      name: 'smoothShading',
      required: false,
      kind: 'boolean',
      description:
        'When true, band faces are tagged smooth and cap ngons stay flat. Defaults to flat. A non-boolean is invalid-smooth-shading.',
    },
  ],
  description:
    'Creates one editable lofted part: corresponding profile rings connected in order as a single part. Legacy mode (profileMode absent, the original form): rings at strictly increasing local z, stable deterministic ids derived from the generated part id (`part-loft-r{baseRevision}-{index}`: `-vertex-ring-{station}-{j}`, faces `-face-band-{segment}-{j}`, caps `-face-cap-start|end`), ring vertex j at station i is (points[j].x, points[j].y, z_i), band quads use the loop [ring_i[j], ring_i[next], ring_{i+1}[next], ring_{i+1}[j]] facing outward for counter-clockwise stations, nonplanar quads are stored as quad records and split along the (i,j)-(i+1,j+1) diagonal (the exporter fan diagonal), capped ends are single coplanar ngon faces (start reversed, normal -Z; end in ring order, normal +Z), face count (stations-1) x points band quads plus 2 cap ngons, vertex count stations x points. LIMITED CHECKING (legacy): only per-station polygons are validated — cross-station self-intersection from twisted correspondences is NOT detected and can produce self-intersecting bands. Parametric mode (profileMode "parametric", S02): 2-32 authored {at, width, ...} ellipse/superellipse sections (signed-power loops with distinct upper/lower heights, offsets and degree rotations in the section plane) on axis x/y/z (default z) with 3-32 segments, interpolated by corresponding points (linear/smooth/catmull-rom/bezier with numeric in/out control sections) at an explicit per-gap subdivision density (total intervals 1-256), so five authored sections yield 49 rings at 12 subdivisions per gap without raising the legacy explicit-station limit; dimensions are checked after interpolation, caps are flat by default and smoothShading tags sides only; the part is built through the generated-mesh gate (`${partId}-vN`/`-fN` element ids, S01 cell joiner: planar quads kept, nonplanar cells split along corners 0-2). Mixed legacy/parametric station records reject. Outline mode (profileMode "outline", S03): 2-32 authored {at, shape} stations — custom simple CCW polygons perimeter-resampled to the shared segments count starting at authored point 0 (the stable seam; clockwise or non-simple outlines reject, never auto-reversed), or rounded rectangles with four D05 corner radii sampled equally per corner (segments divisible by 4; radius 0 keeps one sharp corner) — blended by corresponding points (linear/smooth/catmull-rom; no bézier handles) at the same axis/subdivision rules as parametric, through the generated-mesh gate. Ends are explicit: capStart/capEnd are "flat" (default centre-vertex fan), "open", {type: "point", depth} (one pole vertex), or {type: "round", depth, steps 2-8} (quarter-ellipse rings about the end centroid ending in one shared pole — never duplicate pole vertices); depths are positive outward magnitudes normalized along the end axis on every axis, and all cap rings/faces are recounted in the worst-case preflight. The legacy caps boolean is rejected in outline mode and capStart/capEnd are rejected in legacy/parametric modes (invalid-loft-cap). Position/rotation/scale follow add-part exactly; station coordinates are part-local. Generation is preflighted against the shared expansion budgets (faces per command, worst-case cell splits for parametric lofts; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary commands); over-budget input rejects with expansion-budget-exceeded on stations and leaves the document unchanged. The whole loft is one undo step.',
}

/** `add-mesh`: one editable part built from indexed triangles/loops (G02/G03). */
export const ADD_MESH_DECLARATION: EditCommandDeclaration = {
  type: 'add-mesh',
  schemaName: 'addMesh',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'add-mesh' },
    { name: 'replaceExisting', required: false, kind: 'boolean',
      description: 'Replace only the named part mesh. Supply its current position and partId. Omit placement and name overrides. Unsupported painted or bound targets reject. Preview with edit-batch-preflight.' },
    { name: 'position', required: true, kind: 'vec3' },
    OPTIONAL_CREATION_PART_ID,
    { name: 'rotation', required: false, kind: 'quaternion' },
    { name: 'scale', required: false, kind: 'positiveScale' },
    { name: 'name', required: false, kind: 'clipName' },
    { name: 'baseColor', required: false, kind: 'color' },
    OPTIONAL_PARENT_GROUP_ID,
    {
      name: 'vertices',
      required: true,
      kind: 'meshVertexList',
      description:
        'Part-local [x, y, z] triples (finite, absolute component at most 1000000 in the planner): at most 8192 vertices in one mesh (expansion-budget-exceeded counts preflight before any geometry work). Zero-based face indices address this list; unreferenced vertices reject invalid-topology. Every face carries one ordered loop of 3-32 indices, stored verbatim as a single native face.',
    },
    {
      name: 'faces',
      required: true,
      kind: 'meshFaceList',
      description:
        'Loops {indices, baseColor?, smoothShading?, materialId?, mapping?}: indices holds 3-32 distinct zero-based vertex indices in winding order forming one simple planar polygon, stored as a single native face with its corners preserved in order (concave loops and collinear boundary corners included when triangulable); baseColor (a solid RGBA tuple) overrides the mesh baseColor for that face, smoothShading when true tags the stored face smooth. materialId binds the face to an existing named material (resolved on the working document; an unknown id rejects unknown-material) and mapping {textureId, slot, uvs} maps the face into an existing texture slot (unknown texture rejects missing-texture; a slot that does not belong to that texture, a UV count other than the corner count, and non-finite UV coordinates reject invalid-mesh; no texture is ever created implicitly). UVs are finite upper-left {u, v} pairs, one per corner in order, stored verbatim (values outside 0-1 tile the texture), so adjacent faces sharing a vertex may carry distinct UVs for it. At most 4096 faces and 16384 corners in one mesh; count-first preflight rejects over-budget input with expansion-budget-exceeded before building anything. Zero-length or degenerate loops, nonplanar loops, folded/backtracking corners, self-intersecting (crossing/touching non-adjacent) edges, duplicate loops (even rotated or reversed), triangulation that does not yield n-2 non-degenerate triangles covering every corner and boundary edge, edges with over two incident faces, same-direction shared edges and disconnected vertex fans reject invalid-topology; boundary edges and disconnected components with disjoint indices are allowed.',
    },
  ],
  description:
    'Creates one editable part from an indexed triangle/loop list as a single part with stable deterministic ids derived from the generated part id (`part-mesh-r{baseRevision}-{index}`: vertices `-v{inputIndex}`, faces `-f{inputIndex}`, both suffix-collision-shifted as a whole prefix when any candidate id is occupied document-wide). Position/rotation/scale/name/baseColor/parentGroupId follow add-part exactly (position required; defaults identity rotation, unit scale, zero pivot, name "Mesh", the default primitive colour); a face baseColor overrides the mesh baseColor, and smoothShading is stored only when true. A face may also carry materialId (an existing named material resolved on the working document) and/or mapping {textureId, slot, uvs} into an existing texture slot with one finite upper-left UV pair per corner; references resolve against the working document in batch order (same-batch creations count, forward references reject), the whole batch rejects atomically when a final face references a missing texture/slot/material, and no texture or material is created implicitly. Precedence follows the shared resolver/exporter: a mapped face shows its texture (its materialId binding is retained but shadowed), a solid face resolves its bound material colour over its baseColor. Vertices are part-local finite triples (|component| <= 1000000) addressed by zero-based indices; each face is one ordered loop of 3-32 distinct indices stored as a single native face with corners preserved in order (a concave five-corner panel stays one selectable face; it triangulates to n-2 triangles for render/export). The planner counts vertices/faces/corners first (caps 8192 vertices, 4096 faces, 16384 corners per mesh), then validates structure, appearance references, geometry and indexed-map topology through the shared generated-mesh builder (unreferenced vertices, repeated corners, zero-length/degenerate/nonplanar/self-intersecting/folded loops, duplicate loops even rotated or reversed, triangulation coverage failures, an edge with over two incident faces, a shared edge walked twice in the same direction, and bow-tie vertex fans reject; boundary edges and disconnected components with disjoint indices are allowed, with no welding or orientation reversal). Generation is preflighted against the shared expansion budgets (faces per command; generated parts, faces and parts+faces+vertices work per batch, summed with ordinary and loft commands, charged exactly once); over-budget input rejects with expansion-budget-exceeded and leaves the document unchanged. Affected ids report the new part (and its parent group when parented); referenced textures and materials are not modified. The whole mesh is one undo step.',
}

/** `create-paint-sheet`: fresh arbitrary-UV texture + first mapped face. */
export const CREATE_PAINT_SHEET_DECLARATION: EditCommandDeclaration = {
  type: 'create-paint-sheet',
  schemaName: 'createPaintSheet',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-paint-sheet' },
    {
      name: 'textureId',
      required: true,
      kind: 'stableId',
      description:
        'Stable id for the new sheet texture; must not already exist in the document (duplicate-id).',
    },
    { name: 'name', required: true, kind: 'clipName' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: true, kind: 'referenceId' },
    {
      name: 'width',
      required: true,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_SHEET_DIMENSION,
      description:
        'Sheet width in pixels, an integer from 1 to 4096; width × height must not exceed 8,388,608 pixels (invalid-sheet-size).',
    },
    {
      name: 'height',
      required: true,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_SHEET_DIMENSION,
      description:
        'Sheet height in pixels, an integer from 1 to 4096; width × height must not exceed 8,388,608 pixels (invalid-sheet-size).',
    },
    { name: 'background', required: true, kind: 'color' },
  ],
  description:
    'Creates a fresh arbitrary-UV paint sheet (imported-image semantics: kind imported, null URI, clamp sampling, one owner part) filled with the background colour, and maps one solid face onto it as its first face. The face loop is projected with the atlas planar basis and fitted inside the sheet preserving aspect, centred in the leftover space, with UVs at pixel centres in upper-left-origin coordinates; the face keeps its baseColor and takes slot 0 on the new texture (imported-face convention), leaving every existing slot page untouched. partId must name an existing part (a group id rejects with unknown-part) and be unlocked (part-locked); faceId must name a solid face on that part (unknown-face for unknown/foreign faces, already-mapped for a mapped face); textureId must be unoccupied (duplicate-id). A face with zero projected area rejects with zero-projection-area. Sizes are capped in validation before allocation: each dimension 1-4096 and at most 8,388,608 pixels (invalid-sheet-size). Reports the part, face and new texture. One undo step.',
}

/** `allocate-face-region`: fresh variable-resolution sheet filled by one face (P07). */
export const ALLOCATE_FACE_REGION_DECLARATION: EditCommandDeclaration = {
  type: 'allocate-face-region',
  schemaName: 'allocateFaceRegion',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'allocate-face-region' },
    {
      name: 'textureId',
      required: true,
      kind: 'stableId',
      description:
        'Stable id for the new region sheet texture; must not already exist in the document (duplicate-id).',
    },
    { name: 'name', required: true, kind: 'clipName' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: true, kind: 'referenceId' },
    {
      name: 'width',
      required: true,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_SHEET_DIMENSION,
      description:
        'Region width in pixels, an integer from 1 to 4096; width × height must not exceed 8,388,608 pixels (invalid-sheet-size).',
    },
    {
      name: 'height',
      required: true,
      kind: 'integer',
      minimum: 1,
      maximum: MAX_SHEET_DIMENSION,
      description:
        'Region height in pixels, an integer from 1 to 4096; width × height must not exceed 8,388,608 pixels (invalid-sheet-size).',
    },
    { name: 'background', required: true, kind: 'color' },
  ],
  description:
    'Allocates a fresh variable-resolution paint region for one solid planar face (P07): a new imported sheet of exactly width × height texels filled with the background colour, with the face projected over the ENTIRE rect (full-bleed stretch, unlike create-paint-sheet\'s aspect-preserving centred fit), so a 128×16 strip face gets 128×16 usable texels instead of a centred patch in a fixed slot. Fixed-slot atlas pages are untouched and the region survives archive and GLB export at its declared resolution. partId must name an existing unlocked part (unknown-part / part-locked) and faceId one solid unmapped face on it (unknown-face, already-mapped); textureId must be unoccupied (duplicate-id); sizes are capped in validation (each dimension 1-4096, at most 8,388,608 pixels; invalid-sheet-size). Reports the part, face and new texture. One undo step.',
}

/** Plane choices accepted by `project-uv`, as axis pairs in (u, v) order. */
export const PROJECT_UV_PLANE_VALUES = ['XY', 'XZ', 'ZY'] as const

/** `project-uv`: project a face selection into one continuous UV rectangle. */
export const PROJECT_UV_DECLARATION: EditCommandDeclaration = {
  type: 'project-uv',
  schemaName: 'projectUv',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'project-uv' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'faceIds',
      required: true,
      kind: 'projectFaceIdList',
      description:
        'One to 256 distinct stored face ids, every one on the named part. Each face must be solid or already mapped arbitrarily onto the target sheet.',
    },
    { name: 'textureId', required: true, kind: 'referenceId' },
    {
      name: 'plane',
      required: true,
      kind: 'enum',
      values: PROJECT_UV_PLANE_VALUES,
      description:
        'Part-local projection plane as an axis pair in (u, v) order: XY is u=x, v=y; XZ is u=x, v=z; ZY is u=z, v=y. The positive second axis points up (toward smaller pixel rows).',
    },
    {
      name: 'rect',
      required: true,
      kind: 'uvRect',
      description:
        'Integer top-left rectangle {x, y, width, height} in sheet pixels: x, y >= 0 and width, height >= 1, fully inside the target texture. UVs land at pixel centres within it.',
    },
    {
      name: 'flipU',
      required: false,
      kind: 'boolean',
      description:
        'Mirror the u axis within the rectangle. Defaults to false; a non-boolean is invalid-flip.',
    },
    {
      name: 'flipV',
      required: false,
      kind: 'boolean',
      description:
        'Invert the default vertical mapping (positive second axis up). Defaults to false; a non-boolean is invalid-flip.',
    },
  ],
  description:
    'Projects the selected faces into one continuous UV rectangle on an existing non-atlas sheet texture, using one shared projected AABB over all selected faces\' corner positions on the chosen part-local plane. Mapping per corner: norm = (p - min) / extent per axis (flipU mirrors normU); px = rect.x + normU × (rect.width − 1) + 0.5; py = rect.y + (flipV ? normV : 1 − normV) × (rect.height − 1) + 0.5 (the positive second axis points up by default); uv = (px / textureWidth, py / textureHeight). Selected faces take the sheet with slot 0 and replaced UV loops (corner order and baseColor preserved); texture pixels are never touched. partId must name an existing part (a group id rejects with unknown-part) and be unlocked (part-locked); textureId must name an existing non-atlas texture (missing-texture / atlas-texture-target) and the rect must lie fully inside it (invalid-paint-region). Each face must exist on the part (unknown-face, distinct foreign message) and be solid or already arbitrarily mapped onto the target sheet (mismatched-sheet otherwise). A face with zero projected area on the plane rejects with collapsed-face. Reports the part, the projected face ids in selection order, and the texture id only when a solid face newly referenced it. One undo step.',
}

/** `transform-uv`: numerically move/scale/rotate a UV selection on one sheet. */
export const TRANSFORM_UV_DECLARATION: EditCommandDeclaration = {
  type: 'transform-uv',
  schemaName: 'transformUv',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'transform-uv' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'faceIds',
      required: true,
      kind: 'projectFaceIdList',
      description:
        'One to 256 distinct stored face ids, every one on the named part and arbitrarily mapped onto one same sheet.',
    },
    {
      name: 'pivotPx',
      required: true,
      kind: 'uvPoint',
      description:
        'Pivot in sheet pixel coordinates (continuous, upper-left origin), as an exact finite {x, y} record. Scale and rotation act about this point.',
    },
    {
      name: 'scale',
      required: true,
      kind: 'uvScale',
      description:
        'Per-axis scale factors, each finite and in (0, 1000]. Applied first, about the pivot. Zero, negative, non-finite or over-cap values are invalid-transform.',
    },
    {
      name: 'quarterTurns',
      required: true,
      kind: 'integer',
      description:
        'Clockwise quarter turns (screen coordinates, y down) applied after scale about the pivot; any safe integer is accepted and normalized mod 4 (one turn maps (dx, dy) to (−dy, dx)).',
    },
    {
      name: 'offsetPx',
      required: true,
      kind: 'uvOffset',
      description:
        'Integer pixel translation applied last, as an exact {x, y} record of safe integers.',
    },
  ],
  description:
    'Numerically transforms the UV loops of 1-256 faces that are already arbitrarily mapped onto one same sheet: continuous pixel coords p = (u×texW−0.5, v×texH−0.5) are scaled about pivotPx, rotated quarterTurns clockwise (screen coords: (dx,dy) → (−dy,dx) per turn, normalized mod 4), then translated by offsetPx, and converted back at pixel centres. partId must name an existing part (a group id rejects with unknown-part) and be unlocked (part-locked). Every face must exist on the part (unknown-face, distinct foreign message) and be mapped onto the one same sheet (mismatched-sheet for solid, atlas-slot, other-texture or mixed-sheet faces; missing-texture when its texture record is gone). After the transform, any resulting UV outside [0,1] rejects the batch with uv-out-of-bounds naming every offending face id — overlapping islands inside the sheet are allowed. Texture pixels and corner ordering are preserved; only the selected faces\' UV loops change. Reports the part and transformed face ids (never the texture). One undo step; a linked sheet\'s live link ends via the coordinator observe protocol on commit.',
}

/** `set-sheet-layout`: replace one texture's named regions + lock flag. */
export const SET_SHEET_LAYOUT_DECLARATION: EditCommandDeclaration = {
  type: 'set-sheet-layout',
  schemaName: 'setSheetLayout',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-sheet-layout' },
    { name: 'textureId', required: true, kind: 'referenceId' },
    {
      name: 'regions',
      required: true,
      kind: 'sheetRegionList',
      description:
        'At most 64 unique named integer rectangles {name, x, y, width, height} inside the texture; overlaps allowed. An empty list with locked:false clears the layout.',
    },
    {
      name: 'locked',
      required: true,
      kind: 'boolean',
      description:
        'Lock flag for the new layout. Locked requires at least one region. On an already-locked layout only a pure unlock (identical regions, locked:false) is accepted.',
    },
  ],
  description:
    'Replaces one texture\'s named paint layout (at most 64 unique named in-bounds integer rectangles, overlaps allowed) and its lock flag. `regions: []` with `locked: false` clears the layout entirely. When the current layout is locked, only a pure unlock — identical regions with `locked: false` — is accepted; any region change (including bundled with an unlock) rejects with `layout-locked`. Re-applying the identical layout is a no-op. Unknown textures reject with `missing-texture`; out-of-texture rectangles reject with `invalid-paint-region`. A locked layout is protected afterwards by the shared before/after guard: geometry, UV, dimension or topology changes to that texture reject the whole batch with `layout-locked`, while pixel-only edits (fill, strokes) stay allowed. Reports the texture id. One undo step.',
}

export const SET_DIMENSIONS_DECLARATION: EditCommandDeclaration = {
  type: 'set-dimensions',
  schemaName: 'setDimensions',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-dimensions' },
    { name: 'partId', required: true, kind: 'referenceId' },
    {
      name: 'dimensions',
      required: true,
      kind: 'partDimensions',
      description:
        'One or more exact part-local lengths { x?, y?, z? }, each finite and greater than zero. Length on an axis is (local mesh extent on that axis) × |local scale on that axis|, measured before ancestor transforms, so a scaled or rotated parent does not enter the definition. Omitted axes keep their current scale.',
    },
  ],
  description:
    'Sets exact part-local lengths on the requested axes by adjusting only the part local scale (sign preserved): newScale = scale × (target / (extent × |scale|)), with extent measured from the part mesh vertices. Position, rotation, pivot and mesh (including UVs) are untouched, and unspecified axes keep their scale. partId must name an existing part (a group id rejects with unknown-part) and must be unlocked (part-locked). A requested axis with zero local extent (or a vertex-less mesh) rejects with zero-extent; the required factor must lie within the resize-part bounds (0.001-1000) and produce a finite nonzero scale, otherwise invalid-factor. A changed set reports only the part. One undo step.',
}

/** `set-metadata`: replace a node's whole bounded extras record; null clears it. */
export const SET_METADATA_DECLARATION: EditCommandDeclaration = {
  type: 'set-metadata',
  schemaName: 'setMetadata',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-metadata' },
    { name: 'nodeId', required: true, kind: 'referenceId' },
    { name: 'extras', required: true, kind: 'nullableExtrasRecord' },
  ],
  description:
    'Replaces the entire extras record on one existing part or group (null clears it). Extras are bounded: depth at most 8 (root = 1), at most 16 KiB serialized UTF-8 per record, no unsafe keys (__proto__/constructor/prototype) at any depth, finite JSON values only, and top-level keys starting with "_" are reserved and rejected. nodeId must name an existing part or group (unknown-node); locked parts and groups with locked descendants reject with part-locked. An identical record is a no-op.',
}

/** `set-asset-profile`: attach/replace the spatial contract on a top-level asset root group. */
export const SET_ASSET_PROFILE_DECLARATION: EditCommandDeclaration = {
  type: 'set-asset-profile',
  schemaName: 'setAssetProfile',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-asset-profile' },
    { name: 'rootGroupId', required: true, kind: 'referenceId' },
    { name: 'assetId', required: true, kind: 'stableId' },
    { name: 'family', required: true, kind: 'clipName' },
    { name: 'units', required: true, kind: 'enum', values: ['meters'] },
    { name: 'up', required: true, kind: 'enum', values: ['+Y'] },
    {
      name: 'forward',
      required: true,
      kind: 'enum',
      values: ['+X', '-X', '+Z', '-Z'],
      description:
        'Signed horizontal forward axis. Must be distinct from right and not its opposite (collinear pairs reject).',
    },
    {
      name: 'right',
      required: true,
      kind: 'enum',
      values: ['+X', '-X', '+Z', '-Z'],
      description:
        'Signed horizontal right axis, distinct from forward and not its opposite. No handedness rule is enforced beyond distinctness.',
    },
    {
      name: 'origin',
      required: true,
      kind: 'assetOrigin',
      description:
        'Local-space origin point {position:[x,y,z], label} in the root group local space; position finite, label nonblank (at most 120 code points).',
    },
  ],
  description:
    'Stores an explicit spatial contract as extras.assetProfile (version 1) on one existing TOP-LEVEL group (parentGroupId null); other extras keys on the group are preserved and group transforms/children are never touched (no auto-rotation). assetId uses the stable-id grammar and must be unique document-wide across profiles. family is a nonblank name of at most 120 code points. units must be exactly "meters" and up exactly "+Y"; forward/right are signed horizontal axes (+X/-X/+Z/-Z) that must be distinct and not opposite. origin.position is a finite [x,y,z] point in root-group local space with a nonblank label. A part id or nested group rejects with invalid-root-group, an unknown id with unknown-group, a duplicate assetId with duplicate-id, locked self/descendants with part-locked, and collinear axes with invalid-asset-profile. An identical profile is a no-op. Read it back with the node-metadata query; it publishes unchanged as the GLB root node extras.',
}

/** `create-socket`: create an empty socket group with validated extras (A2). */
export const CREATE_SOCKET_DECLARATION: EditCommandDeclaration = {
  type: 'create-socket',
  schemaName: 'createSocket',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-socket' },
    { name: 'parentGroupId', required: true, kind: 'referenceId' },
    { name: 'groupId', required: true, kind: 'stableId' },
    { name: 'name', required: true, kind: 'clipName' },
    {
      name: 'role',
      required: true,
      kind: 'enum',
      values: ['mount', 'ground-contact', 'hitch', 'placement'],
    },
    { name: 'position', required: true, kind: 'vec3' },
    { name: 'rotation', required: true, kind: 'quaternion' },
    {
      name: 'spanM',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Optional guide span in meters; when present it must be finite and > 0. Absent means the editor default guide size applies.',
    },
  ],
  description:
    'Creates one empty unit-scale group (scale exactly 1, pivot 0) under an existing parent group, carrying extras.socket {version:1, name, role, spanM?}; rotation is normalized before storage. groupId must be unused across parts and groups (duplicate-id) and name must be unique among sockets in the same top-level root subtree (duplicate-socket-name; the same name under a different root is fine). parentGroupId must name an existing group (unknown-group; a part id rejects with invalid-parent). Locked parents (self, ancestors, locked descendants) reject with part-locked. The socket draws editor-only axes/name guides (never exported) and later edits go through group transforms. One undo step; reports the new group and its parent.',
}

/**
 * All 65 command declarations in published `oneOf` order (the order the
 * advertised catalog has always used, with the lowpoly-modler-kbu.7
 * commands appended, then the lowpoly-modler-mgu.2 discrete modeling
 * commands, then the lowpoly-modler-mgu.3 shared transform and grouping
 * commands, then the lowpoly-modler-mgu.4 worker-backed Weld command,
 * then the lowpoly-modler-1p3.5 bounded linear-array expansion command,
 * then the lowpoly-modler-1p3.6 bounded radial-array expansion command,
 * then the lowpoly-modler-1p3.7 mirrored-hierarchy mirror-group command,
 * then the lowpoly-modler-1p3.8 seeded scatter-parts command, then the
 * lowpoly-modler-1p3.9 tubular create-arc command, then the
 * lowpoly-modler-1p3.10 lathe-profile command, then the
 * lowpoly-modler-1p3.11 sweep-profile command, then the
 * lowpoly-modler-1p3.12 bounded-selector recolor-faces command, then the
 * lowpoly-modler-1p3.13 bulk paint-gradient and paint-stripes commands, then
 * the lowpoly-modler-1p3.14 named-material commands, then the
 * lowpoly-modler-1p3.15 baked-spin animate-rotation command, then the
 * lowpoly-modler-1p3.16 animate-orbit / animate-oscillate / animate-pulse
 * multi-target motion commands, then the lowpoly-modler-1p3.18 revision-pinned
 * simplify-parts command, then the lowpoly-modler-1p3.19
 * set-primitive-segments command, then the lowpoly-modler-e9n.1
 * move-vertices command, then the lowpoly-modler-e9n.2 pull-face command, then
 * the lowpoly-modler-e9n.3 inset-face command, then the
 * lowpoly-modler-e9n.4 align-parts command, then the
 * lowpoly-modler-e9n.5 set-dimensions command, then the
 * lowpoly-modler-e9n.6 loft-profile command, then the
 * lowpoly-modler-1fa.1 create-paint-sheet command, then the
 * lowpoly-modler-1fa.2 project-uv command, then the
 * lowpoly-modler-1fa.3 transform-uv command, then the
 * lowpoly-modler-3vw.1 set-asset-profile command, then the
 * lowpoly-modler-1fa.5 set-sheet-layout command, then the
 * lowpoly-modler-3vw.2 create-socket command, then the
 * lowpoly-modler-d3m.1.2 add-mesh command).
 * The generator emits `$defs` and the command `oneOf` in exactly this order.
 */
/** `save-camera`: save/replace/remove one named camera record (R06, R07 options). */
export const SAVE_CAMERA_DECLARATION: EditCommandDeclaration = {
  type: 'save-camera',
  schemaName: 'saveCamera',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'save-camera' },
    { name: 'cameraId', required: true, kind: 'stableId' },
    {
      name: 'name',
      required: false,
      kind: 'clipName',
      description:
        'Display name; required unless remove is true.',
    },
    {
      name: 'position',
      required: false,
      kind: 'vec3',
      description: 'Absolute camera position; required unless remove is true.',
    },
    {
      name: 'target',
      required: false,
      kind: 'vec3',
      description: 'Absolute look-at target; required unless remove is true.',
    },
    { name: 'up', required: false, kind: 'vec3' },
    {
      name: 'projection',
      required: false,
      kind: 'enum',
      values: ['perspective', 'orthographic'],
    },
    {
      name: 'fovDegrees',
      required: false,
      kind: 'number',
      minimum: 0,
      maximum: 180,
      description:
        'Perspective lens only: vertical FOV, finite and >0 and <180. Incompatible with orthographic projection.',
    },
    {
      name: 'orthoHeight',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Orthographic lens only: frustum height in world units, finite and >0. Incompatible with perspective projection.',
    },
    {
      name: 'locked',
      required: false,
      kind: 'boolean',
      description:
        'Authored camera lock (FL8.4): true protects the record from replacement, removal and shot-parameter changes until an explicit replace with locked:false.',
    },
    {
      name: 'shift',
      required: false,
      kind: 'cameraShift',
      description:
        'Normalized framing shift in full frame widths (x) and heights (y), positive moving the subject right/up (FL8.4); finite x and y only.',
    },
    {
      name: 'near',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Manual near clip plane (FL8.4), supplied together with far as finite 0 < near < far; omitted derives planes from posed bounds.',
    },
    {
      name: 'far',
      required: false,
      kind: 'number',
      minimum: 0,
      description:
        'Manual far clip plane (FL8.4), supplied together with near as finite far > near > 0.',
    },
    {
      name: 'attachmentNodeId',
      required: false,
      kind: 'stableId',
      description:
        'Ride/attachment node id (FL8.11): existing part or group whose posed world transform supplies the camera eye; requires attachmentOffset and persists in formatVersion 29.',
    },
    {
      name: 'attachmentOffset',
      required: false,
      kind: 'vec3',
      description:
        'Attachment offset vector in attachmentSpace (default local); finite x, y and z; required with attachmentNodeId.',
    },
    {
      name: 'attachmentSpace',
      required: false,
      kind: 'enum',
      values: ['local', 'world'],
      description:
        'Declared attachment offset space: local transforms the offset by the node world matrix (including scale); world adds it to the node origin in world axes. Default local.',
    },
    {
      name: 'attachmentRotation',
      required: false,
      kind: 'quaternion',
      description:
        'Attachment-local orientation offset quaternion (finite nonzero) used by riding cameras without aim; requires attachmentNodeId.',
    },
    {
      name: 'aimNodeId',
      required: false,
      kind: 'stableId',
      description:
        'Aim/target node id (FL8.11): existing part or group whose posed target offset the camera aims toward; requires aimOffset.',
    },
    {
      name: 'aimOffset',
      required: false,
      kind: 'vec3',
      description:
        'Aim target offset vector in aimSpace (default local); finite x, y and z; required with aimNodeId.',
    },
    {
      name: 'aimSpace',
      required: false,
      kind: 'enum',
      values: ['local', 'world'],
      description:
        'Declared aim offset space: local transforms the offset by the node world matrix; world adds it to the node origin in world axes. Default local.',
    },
    {
      name: 'aimRollDegrees',
      required: false,
      kind: 'number',
      description:
        'Additive authored twist about the aim view direction in degrees; finite; requires aimNodeId.',
    },
    {
      name: 'replace',
      required: false,
      kind: 'boolean',
      description:
        'Replace the whole record when cameraId already exists instead of rejecting duplicate-id (default false). Replacing a locked record requires locked:false; otherwise it rejects camera-locked. A projection change that makes an existing clip camera lane incompatible rejects camera-projection-incompatible with affectedClipIds; a same-projection replacement is allowed.',
    },
    {
      name: 'remove',
      required: false,
      kind: 'boolean',
      description:
        'Remove the named camera instead of saving it; pose/lens fields must be omitted and the id must exist (unknown-camera). Locked records reject camera-locked until unlocked; a camera referenced by any clip camera lane or camera cut lane rejects camera-in-use with affectedClipIds; removing a startup/output reference clears it. Mutually exclusive with replace.',
    },
  ],
  description:
    'Saves one named camera record at a caller-supplied stable id with a validated explicit pose (position differs from target; up when present is nonzero and not parallel to the view). Lens fields pair with the effective projection (fovDegrees perspective-only, orthoHeight orthographic-only; omitted projection derives from the lens). Optional locked, normalized shift and manual near/far (FL8.4) persist in formatVersion 27. Optional node binding fields attachmentNodeId/attachmentOffset/attachmentSpace/attachmentRotation and aimNodeId/aimOffset/aimSpace/aimRollDegrees (FL8.11) persist in formatVersion 29; referenced nodes must exist in the working document (unknown-node otherwise), and attachment/aim node and offset must be supplied together. A duplicate camera id rejects with duplicate-id and nothing is saved, unless replace is true, which replaces the whole record in place (locked records reject camera-locked unless locked:false explicitly unlocks); replacing a camera with a different projection while any clip camera lane keys that camera rejects camera-projection-incompatible with affectedClipIds, while same-projection replacement is allowed; remove:true instead deletes the record (pose/lens/binding fields must be omitted; locked records reject camera-locked; unknown ids reject with unknown-camera; a camera referenced by any clip camera lane or camera cut lane rejects camera-in-use with affectedClipIds) and clears startup/output references. One undo step.',
}

/** `set-presentation`: patch project presentation defaults (R12). */
export const SET_PRESENTATION_DECLARATION: EditCommandDeclaration = {
  type: 'set-presentation',
  schemaName: 'setPresentation',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-presentation' },
    {
      name: 'background',
      required: false,
      kind: 'nullableBackground',
      description:
        "Opaque [r,g,b] clear color (integers 0-255) or 'transparent'; null clears to the legacy transparent default.",
    },
    {
      name: 'ditheredLighting',
      required: false,
      kind: 'nullableBoolean',
      description: 'Ordered dither lighting; true (legacy default) or false for flat matte shading. Null clears to the default.',
    },
    {
      name: 'antialias',
      required: false,
      kind: 'nullableBoolean',
      description: 'Antialiasing at renderer construction; true (legacy default) or false. Null clears to the default.',
    },
    {
      name: 'outlines',
      required: false,
      kind: 'nullableBoolean',
      description: 'Low-poly edge outlines in renders and the editor viewport (R13); false (legacy default) or true. Null clears to the default.',
    },
    {
      name: 'glow',
      required: false,
      kind: 'nullableBoolean',
      description: 'Optional glow for bright surfaces in physical renders (M10): capped reduced-resolution bloom preserving alpha; false/absent (legacy default) renders byte-identical. Null clears to the default.',
    },
    {
      name: 'ambient',
      required: false,
      kind: 'nullableAmbientLight',
      description:
        'Ambient light (M08): {color [r,g,b] integers 0-255, intensity finite >=0}; null clears to the legacy ambient floor. Resolved over the shared rig in viewport and physical renders.',
    },
    {
      name: 'directional',
      required: false,
      kind: 'nullableDirectionalLight',
      description:
        'Directional light (M08): {color, intensity finite >=0, direction finite nonzero vec3 (normalized at resolve)}; null clears to the legacy fixed key light and also clears directionSpace unless directionSpace is supplied.',
    },
    {
      name: 'grain',
      required: false,
      kind: 'nullableGrain',
      description:
        'Complete grain profile (M02): {cellPx finite 1-6, strength finite 0-1, bands integer 2-16}; supplied record replaces the whole profile, null clears to the legacy shading path without forcing ditheredLighting off/on.',
    },
    {
      name: 'directionSpace',
      required: false,
      kind: 'nullableDirectionSpace',
      description:
        "Directional direction basis (M02): 'camera' stores camera-relative space (requires a directional record in the candidate; rejected when the same patch clears directional), 'world' canonicalizes to absent (world), null clears to world/absent.",
    },
    {
      name: 'pointLights',
      required: false,
      kind: 'nullablePointLightList',
      description:
        'Bounded world-space point lights (M09): at most 8 records {id stable string, color [r,g,b] integers 0-255, position finite vec3, intensity finite >=0, range finite >0} with unique ids; the array replaces the whole set (empty array clears all); null clears to no point lights. Invalid entries reject invalid-point-lights naming the entry field.',
    },
    {
      name: 'defaultCameraId',
      required: false,
      kind: 'nullableReferenceId',
      description:
        'Startup (default) named camera id (R08), applied once on project open; must name an existing saved camera (unknown ids reject unknown-camera). Null clears to the legacy default startup view.',
    },
    {
      name: 'outputCameraId',
      required: false,
      kind: 'nullableReferenceId',
      description:
        'Explicit output named camera id (FL8.4), independent from startup; must name an existing saved camera (unknown ids reject unknown-camera). Null clears the output selection.',
    },
    {
      name: 'orderedFog',
      required: false,
      kind: 'nullableOrderedFog',
      description:
        'Complete ordered-fog record (R06 wiring, formatVersion 39): every field optional (enabled, density/heightDensity [0,4], clear/farDistance [0,1000000] with far >= clear, skyDistance (0,1000000], levels integer [2,32], orderedStrength [0,1], cellPx [1,16], worldCellSize (0,10], tint [r,g,b] integers 0-255, scattering [0,4], referenceHeight [-1000000,1000000], heightScale (0,1000], driftX/driftY [-100,100], anchor screen|world, alphaPolicy preserve|coverage, backgroundPolicy clear|sky); the supplied record replaces the whole profile, null clears to the legacy shading path.',
    },
    {
      name: 'localFogVolumes',
      required: false,
      kind: 'nullableLocalFogVolumes',
      description:
        'Complete local-fog config (R07, format 40): {enabled?, volumes 1-4 with unique ids, maxSamplesPerRay integer [0,8], tier marched|analytic, levels integer [2,32], orderedStrength [0,1]}; box/sphere/cone volumes with bounded density, softness, scattering, noise, drift, tint and extent fields enforced at runtime. Replaces the whole set; null clears local fog.',
    },
    {
      name: 'cinematicTone',
      required: false,
      kind: 'nullableCinematicTone',
      description:
        'Complete cinematic tone record (R05 wiring, formatVersion 37): every field optional (enabled boolean, blackPoint [0,0.999], shadowFloor [0,1], exposure [0,32], shoulder [0,1], bands integer [2,32], strength [0,1], cellPx [1,16], restCellSize (0,10], anchor rest|screen, localCoupling independent|legacy); the supplied record replaces the whole profile, null clears to the legacy shading path.',
    },
    {
      name: 'contactAO',
      required: false,
      kind: 'nullableContactAO',
      description:
        'Complete contact-AO record (R09, format 42): all fields optional; replaces the profile, null clears. Bakes are derived, not persisted.',
    },
    {
      name: 'seededParticles',
      required: false,
      kind: 'nullableSeededParticles',
      description:
        'Complete seeded-particles config (R10, format 41): {enabled?, emitters 1-32 with unique ids, maxLiveParticles integer [0,1024], levels integer [2,32], orderedStrength [0,1]}; emitter presets dust|exhaust|haze, shapes point|sphere|box with bounded numeric/byte/vec3/quaternion fields enforced at runtime. Replaces the whole emitter set; null clears to no seeded particles.',
    },
  ],
  atLeastOneOf: [['background'], ['ditheredLighting'], ['antialias'], ['outlines'], ['glow'], ['ambient'], ['directional'], ['grain'], ['directionSpace'], ['pointLights'], ['defaultCameraId'], ['outputCameraId'], ['orderedFog'], ['localFogVolumes'], ['cinematicTone'], ['seededParticles'], ['contactAO']],
  description:
    'Patches presentation defaults (background, ditheredLighting, antialias, outlines, glow, ambient/directional lighting, grain, directionSpace, point lights, cameras, fog, tone, particles, contact AO) in one undo step: omitted preserves, null clears, clearing all removes presentation. Record fields replace wholesale. Explicit render options win; malformed values reject invalid-presentation.',
}

/**
 * `snap-sockets`: mate two authored socket groups by moving one explicit
 * assembly root (2qk.1). The mating convention lives in
 * `src/scene/socketFit.ts`; this declaration is the wire shape shared by
 * the runtime validator and the generated schema.
 */
export const SNAP_SOCKETS_DECLARATION: EditCommandDeclaration = {
  type: 'snap-sockets',
  schemaName: 'snapSockets',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'snap-sockets' },
    { name: 'movingRootId', required: true, kind: 'referenceId' },
    { name: 'movingSocketId', required: true, kind: 'referenceId' },
    { name: 'targetSocketId', required: true, kind: 'referenceId' },
    {
      name: 'fitRevision',
      required: true,
      kind: 'integer',
      minimum: 0,
      description:
        'Revision returned by the matching socket-fit preview. Must equal the batch baseRevision (older rejects stale-preview; ahead rejects invalid-preview-revision).',
    },
    {
      name: 'rollDegrees',
      required: false,
      kind: 'number',
      description:
        'Roll about the moving socket local +Y mating normal after the normal flip; finite, default 0 aligns the moving +X with the target +X.',
    },
    {
      name: 'offset',
      required: false,
      kind: 'vec3',
      description:
        'Clearance translation in the target socket local axes (finite, default zero), applied before the moving assembly is placed.',
    },
  ],
  description:
    'Mates the moving assembly root to a target socket by aligning the two authored socket frames with the documented mating convention (socket local +Y is the mating axis, axes anti-parallel at roll 0, optional roll about that normal, optional offset in target-socket axes). The moving root is translated and rotated rigidly in its own parent space, preserving its authored scale, pivot, descendants and unrelated keys. Both ids must be validated socket groups (unknown-socket); the moving socket must sit inside movingRootId (moving-socket-outside-root); the target must not sit inside the moving subtree (target-in-moving-subtree); roles must mate under mount/hitch or same-role placement/ground-contact (role-mismatch); keyed moving/socket/target frames reject animated-target; mirrored, sheared or singular frames reject transform-not-representable. fitRevision must match the batch baseRevision. One undo step; reports the moved assembly root.',
}

/**
 * `set-camera-key` / `replace-camera-keys` / `move-camera-key` /
 * `delete-camera-key`: revision-checked typed camera key operations (FL8.15).
 * They author the camera lane of an existing clip through the shared editor
 * camera key operations, preserving locks, validators and one-step undo.
 */
export const SET_CAMERA_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'set-camera-key',
  schemaName: 'setCameraKey',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-camera-key' },
    { name: 'cameraId', required: true, kind: 'referenceId' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    {
      name: 'coordinateSpace',
      required: false,
      kind: 'enum',
      values: CAMERA_KEY_COORDINATE_SPACE_VALUES,
      description:
        'Space of eye/rotation/focus: world (default) is absolute world space and converts into the saved camera binding space; binding is the stored camera-key space.',
    },
    {
      name: 'frame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'eye', required: true, kind: 'vec3', description: 'World-space eye position, or binding-space eye when coordinateSpace is binding.' },
    { name: 'rotation', required: true, kind: 'poseRotation', description: 'World-space unit orientation, or binding-space orientation when coordinateSpace is binding.' },
    {
      name: 'focus',
      required: true,
      kind: 'number',
      minimum: 0,
      description: 'Focus distance along local forward (-Z); finite and > 0.',
    },
    { name: 'fovDegrees', required: false, kind: 'number', minimum: 0, maximum: 180, description: 'Perspective lens only; required for perspective cameras, finite 0<fov<180.' },
    { name: 'orthoHeight', required: false, kind: 'number', minimum: 0, description: 'Orthographic lens only; required for orthographic cameras, finite > 0.' },
    { name: 'shift', required: false, kind: 'cameraShift' },
    { name: 'hold', required: false, kind: 'number', minimum: 0, description: 'Outgoing hold length in frames, finite >= 0.' },
    { name: 'easing', required: false, kind: 'enum', values: ['linear', 'eased'] },
  ],
  description:
    'Upserts one typed full camera pose key on an existing clip camera lane. cameraId must name an existing saved camera (unknown-camera) and clipId an existing clip (unknown-clip); locked cameras reject camera-locked; frames must lie within clip endFrame (frame-out-of-range). Lens fields must match the camera projection (invalid-lens): perspective requires fovDegrees in (0,180) and forbids orthoHeight; orthographic requires positive orthoHeight and forbids fovDegrees. coordinateSpace world (default) converts pose fields into the camera binding space; binding stores them directly. An identical key is a no-op. One undo step; never touches model tracks or scene objects.',
}

export const REPLACE_CAMERA_KEYS_DECLARATION: EditCommandDeclaration = {
  type: 'replace-camera-keys',
  schemaName: 'replaceCameraKeys',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'replace-camera-keys' },
    { name: 'cameraId', required: true, kind: 'referenceId' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    {
      name: 'coordinateSpace',
      required: false,
      kind: 'enum',
      values: CAMERA_KEY_COORDINATE_SPACE_VALUES,
      description:
        'Space of every key eye/rotation/focus: world (default) converts each key into the saved camera binding space; binding stores keys directly.',
    },
    { name: 'startFrame', required: true, kind: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
    { name: 'endFrame', required: true, kind: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
    { name: 'keys', required: true, kind: 'cameraKeyList', description: `Explicit camera key batch: 1-${MAX_CAMERA_KEYS_PER_COMMAND} full pose keys with distinct frames inside the inclusive replacement range.` },
  ],
  description:
    'Replaces all camera keys inside the inclusive frame range [startFrame,endFrame] with an explicit batch of full typed camera pose keys (1-256, distinct frames in range), independent of any motion preset. Existing keys outside the range and all model tracks are preserved untouched. Locked cameras reject camera-locked; range/keys errors reject frame-out-of-range or key-collision; invalid lenses reject invalid-lens; identical replacement is a no-op. One undo step.',
}

export const MOVE_CAMERA_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'move-camera-key',
  schemaName: 'moveCameraKey',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'move-camera-key' },
    { name: 'cameraId', required: true, kind: 'referenceId' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'fromFrame', required: true, kind: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
    { name: 'toFrame', required: true, kind: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
  ],
  description:
    'Moves one existing camera key on a clip camera lane to another frame without changing pose. cameraId/clipId must exist; locked cameras reject camera-locked; missing source rejects missing-key; occupied destination rejects key-collision; frames lie within clip endFrame. One undo step; model tracks untouched.',
}

export const DELETE_CAMERA_KEY_DECLARATION: EditCommandDeclaration = {
  type: 'delete-camera-key',
  schemaName: 'deleteCameraKey',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-camera-key' },
    { name: 'cameraId', required: true, kind: 'referenceId' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'frame', required: true, kind: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
  ],
  description:
    'Deletes one existing camera key at frame from a clip camera lane; removing the final key removes the empty camera track. cameraId/clipId must exist; locked cameras reject camera-locked; missing key rejects missing-key. One undo step; model tracks untouched.',
}

export const BIND_CAMERA_DECLARATION: EditCommandDeclaration = {
  type: 'bind-camera',
  schemaName: 'bindCamera',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bind-camera' },
    { name: 'cameraId', required: true, kind: 'referenceId' },
    { name: 'attachmentNodeId', required: false, kind: 'referenceId', description: 'Ride/attachment node id; existing part or group.' },
    { name: 'attachmentOffset', required: false, kind: 'vec3', description: 'Attachment offset in attachmentSpace; omitted derives it to preserve world placement.' },
    { name: 'attachmentSpace', required: false, kind: 'enum', values: ['local', 'world'] },
    { name: 'aimNodeId', required: false, kind: 'referenceId', description: 'Aim/target node id; existing part or group.' },
    { name: 'aimOffset', required: false, kind: 'vec3', description: 'Aim target offset in aimSpace; omitted derives it to preserve world placement.' },
    { name: 'aimSpace', required: false, kind: 'enum', values: ['local', 'world'] },
    { name: 'aimRollDegrees', required: false, kind: 'number', description: 'Additive authored aim twist in degrees; finite.' },
    { name: 'clipId', required: false, kind: 'referenceId', description: 'Committed clip supplying posed node matrices and key conversion.' },
    { name: 'frame', required: false, kind: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
  ],
  atLeastOneOf: [['attachmentNodeId'], ['aimNodeId']],
  description:
    'Binds a saved camera to an attachment (ride) and/or aim node, preserving world placement at the reference frame and converting existing clip camera keys into binding space. At least one of attachmentNodeId/aimNodeId is required; offsets omitted derive pose-preserving values in the declared local (default) or world space. Unknown nodes reject unknown-node; locked cameras reject camera-locked; unknown clipId rejects unknown-clip; out-of-range frame rejects frame-out-of-range. One undo step; scene objects and model tracks are untouched.',
}

export const DETACH_CAMERA_DECLARATION: EditCommandDeclaration = {
  type: 'detach-camera',
  schemaName: 'detachCamera',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'detach-camera' },
    { name: 'cameraId', required: true, kind: 'referenceId' },
    { name: 'clipId', required: false, kind: 'referenceId', description: 'Committed clip whose keyed pose supplies the detach bake frame.' },
    { name: 'frame', required: false, kind: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
  ],
  description:
    'Detaches a bound saved camera, baking the resolved world pose at the reference frame into the saved record and converting every clip camera key back to world-space eye/rotation/focus so no frame jumps (inserting a key at the reference frame when detaching between existing keys). No binding is a no-op. Locked cameras reject camera-locked; unknown clipId rejects unknown-clip; out-of-range frame rejects frame-out-of-range. One undo step; scene objects and model tracks are untouched.',
}

/**
 * `remap-clip-time` operation kinds and bounds (M04 phase 2). Mirrors
 * `TimeRemapOperation` in `src/editor/timeRemap.ts` and
 * `SUPPORTED_CLIP_FPS` in `src/editor/animationTypes.ts` (kept
 * dependency-free here so the generator can evaluate this module);
 * `remapClipTime.test.ts` pins the two lists equal. Stretch/insert frame
 * fields are nonnegative safe integers and durations positive safe
 * integers at the clip's source rate (runtime checks; the schema carries
 * the per-kind field shapes only). Lane-id lists (selected scope and
 * locked lanes) hold at most 4096 distinct nonblank strings.
 */
export const TIME_REMAP_OPERATION_KIND_VALUES = [
  'stretch-interval',
  'insert-gap',
  'convert-fps',
] as const
export const TIME_REMAP_FPS_VALUES = [24, 30, 48, 60] as const
export const TIME_REMAP_SCOPE_KIND_VALUES = ['all', 'selected'] as const
export const MAX_TIME_REMAP_LANE_IDS = 4096

/**
 * `remap-clip-time` (M04 phase 2): pinned dry-run or apply of one pure
 * planner remap (`planDocumentTimeRemap`/`applyTimeRemapPlan`) against the
 * working document at the command's position in the batch. The batch
 * `baseRevision` is the pin — a stale revision rejects before any
 * planning, and apply always re-plans in-batch (client-supplied plans are
 * never accepted). `dryRun: true` mutates nothing and returns a bounded
 * summary on the batch result (`timeRemapDryRuns`); otherwise the remap
 * commits as exactly one undo step (an identity remap is a no-op). Locked
 * cameras contribute locked lanes natively via the document planner;
 * `lockedLaneIds` adds explicit planner locks. Scope is explicit and
 * lane-granular (`all` by default, or `selected` with lane ids from the
 * dry-run lane list); FPS conversion refuses a partial scope in the
 * planner.
 */
export const REMAP_CLIP_TIME_DECLARATION: EditCommandDeclaration = {
  type: 'remap-clip-time',
  schemaName: 'remapClipTime',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'remap-clip-time' },
    {
      name: 'clipId',
      required: true,
      kind: 'referenceId',
      description:
        'Exact stored clip id to remap (unknown clips reject unknown-clip on apply; a dry run reports it in its bounded summary instead).',
    },
    {
      name: 'operation',
      required: true,
      kind: 'timeRemapOperation',
      description:
        'One JSON object: {kind:"stretch-interval", startFrame, endFrameExclusive, durationFrames} | {kind:"insert-gap", atFrame, durationFrames} | {kind:"convert-fps", targetFps}. Frames/durations are positive-or-nonnegative safe integers at the source rate as applicable (startFrame >= 0, endFrameExclusive > startFrame, atFrame >= 0, durationFrames > 0); targetFps is one of 24, 30, 48, 60. Per-kind field presence is a runtime rule (invalid-time-remap).',
    },
    {
      name: 'scope',
      required: false,
      kind: 'timeRemapScope',
      description:
        'Lane scope: omitted or {kind:"all"} remaps every lane; {kind:"selected", laneIds:[...]} remaps only the named lanes (1-4096 distinct lane ids, e.g. "pose:<nodeId>", "camera:<cameraId>", "camera-cuts", "marker:<id>", "texture:<id>", "property:<kind>:<targetId>:<property>"; discover them with a dry run). The clip-clock lane is always structural. FPS conversion refuses a partial scope.',
    },
    {
      name: 'lockedLaneIds',
      required: false,
      kind: 'timeRemapLaneIdList',
      description:
        'Optional planner locks: lane ids (same grammar as scope.laneIds) that must not move; a remap that would move a locked lane rejects time-remap-locked. Locked cameras in the document already lock their camera lanes natively. Unknown lock ids reject unknown-locked-lane.',
    },
    {
      name: 'dryRun',
      required: false,
      kind: 'boolean',
      description:
        'True plans only: nothing is mutated, no undo entry is created, and the bounded summary (ok, mapped errors with planner codes, collisions, rounding warnings, counts, before/after endpoints, untouched lanes, lane list) rides the successful batch result as timeRemapDryRuns. False or omitted applies the remap in-batch (re-planned natively, never from a client plan) as one undo step.',
    },
  ],
  description:
    'Duration-preserving FPS conversion or ripple retiming of one clip across every registered time lane (pose, camera incl. holds, cuts, markers, texture variants, property tracks, clip clock) through the M04 pure planner. Dry runs are pinned read-only planning with a bounded summary; applies re-plan against the working document inside the batch and commit the single clip replacement as one undo step, refusing the whole batch on any planner error (collisions, locked lanes, displaced frame-zero cut, over-budget moves, unregistered owners, stale-plan backstop). Identity remaps are no-ops.',
}

/** `create-bezier-route`: persist one M08 route record (1.17 repair R1). */
export const CREATE_BEZIER_ROUTE_DECLARATION: EditCommandDeclaration = {
  type: 'create-bezier-route',
  schemaName: 'createBezierRoute',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-bezier-route' },
    {
      name: 'route',
      required: true,
      kind: 'jsonRecord',
      description:
        'Full BezierPathRecord (version 1): id, name, closed, space (world|local with parentId), anchors with absolute handles, optional distanceCurve. Validated semantically on apply (invalid-bezier-route); a duplicate route id rejects duplicate-id.',
    },
  ],
  description:
    'Persists one reusable Bézier route record at format 45 in one undo step. The record is validated in full (anchors, degenerate length, curve cross-checks); unknown local parents reject unknown-node.',
}

/** `modify-bezier-route`: whole-record replace of one persisted route (R1). */
export const MODIFY_BEZIER_ROUTE_DECLARATION: EditCommandDeclaration = {
  type: 'modify-bezier-route',
  schemaName: 'modifyBezierRoute',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'modify-bezier-route' },
    { name: 'routeId', required: true, kind: 'referenceId' },
    {
      name: 'route',
      required: true,
      kind: 'jsonRecord',
      description: 'Replacement BezierPathRecord; its id must equal routeId.',
    },
  ],
  description:
    'Replaces one persisted route record wholesale after full validation. Unknown route ids reject unknown-route.',
}

/** `delete-bezier-route`: remove one route; referenced routes refuse (R1). */
export const DELETE_BEZIER_ROUTE_DECLARATION: EditCommandDeclaration = {
  type: 'delete-bezier-route',
  schemaName: 'deleteBezierRoute',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-bezier-route' },
    { name: 'routeId', required: true, kind: 'referenceId' },
  ],
  description:
    'Removes one persisted route. Rejects route-in-use while any path constraint or camera rig still references it, and unknown-route for an unknown id.',
}

/** `create-path-constraint`: persist one M09 constraint record (R1). */
export const CREATE_PATH_CONSTRAINT_DECLARATION: EditCommandDeclaration = {
  type: 'create-path-constraint',
  schemaName: 'createPathConstraint',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-path-constraint' },
    {
      name: 'constraint',
      required: true,
      kind: 'jsonRecord',
      description:
        'Full PathConstraintRecord (version 1): id, subjectId, optional clipId scope, pathRouteId or anchor position driver, attitude (keep|path|path-banked|look-at|anchor-normal), lookAt/bank/damping as authored. Validated against the document and route collection on apply (invalid-path-constraint / unknown-node / unknown-route / unknown-clip); duplicate constraint ids and duplicate active subjects reject.',
    },
  ],
  description:
    'Persists one path/look-at/socket constraint record at format 45 in one undo step, preflighted against the working document (subject, targets, anchors, routes, dependency order).',
}

/** `modify-path-constraint`: whole-record replace of one constraint (R1). */
export const MODIFY_PATH_CONSTRAINT_DECLARATION: EditCommandDeclaration = {
  type: 'modify-path-constraint',
  schemaName: 'modifyPathConstraint',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'modify-path-constraint' },
    { name: 'constraintId', required: true, kind: 'referenceId' },
    {
      name: 'constraint',
      required: true,
      kind: 'jsonRecord',
      description: 'Replacement PathConstraintRecord; its id must equal constraintId.',
    },
  ],
  description:
    'Replaces one persisted constraint record wholesale after full document-aware preflight. Unknown constraint ids reject unknown-constraint.',
}

/** `delete-path-constraint`: remove one constraint record (R1). */
export const DELETE_PATH_CONSTRAINT_DECLARATION: EditCommandDeclaration = {
  type: 'delete-path-constraint',
  schemaName: 'deletePathConstraint',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-path-constraint' },
    { name: 'constraintId', required: true, kind: 'referenceId' },
  ],
  description:
    'Removes one persisted constraint record. Unknown constraint ids reject unknown-constraint.',
}

/** `create-camera-rig`: persist one M10 camera rig record (R1). */
export const CREATE_CAMERA_RIG_DECLARATION: EditCommandDeclaration = {
  type: 'create-camera-rig',
  schemaName: 'createCameraRig',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-camera-rig' },
    {
      name: 'rig',
      required: true,
      kind: 'jsonRecord',
      description:
        'Full CameraRigRecord (version 1): id, cameraId, optional clipId scope, profile (chase|shoulder|dolly|orbit|crane|look-at|rail|handheld), start/end frames and one driver per channel (position/aim/lens/shift/secondary). Ownership-preflighted against the document and route collection on apply (invalid-camera-rig / unknown-camera / unknown-clip / unknown-node / unknown-route); duplicate rig ids reject duplicate-id.',
    },
  ],
  description:
    'Persists one editable camera rig source at format 45 in one undo step, preflighted for profile/channel ownership against the working document.',
}

/** `modify-camera-rig`: whole-record replace of one rig (R1). */
export const MODIFY_CAMERA_RIG_DECLARATION: EditCommandDeclaration = {
  type: 'modify-camera-rig',
  schemaName: 'modifyCameraRig',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'modify-camera-rig' },
    { name: 'rigId', required: true, kind: 'referenceId' },
    {
      name: 'rig',
      required: true,
      kind: 'jsonRecord',
      description: 'Replacement CameraRigRecord; its id must equal rigId.',
    },
  ],
  description:
    'Replaces one persisted rig record wholesale after full ownership preflight. Unknown rig ids reject unknown-rig.',
}

/** `delete-camera-rig`: remove one rig record (R1). */
export const DELETE_CAMERA_RIG_DECLARATION: EditCommandDeclaration = {
  type: 'delete-camera-rig',
  schemaName: 'deleteCameraRig',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'delete-camera-rig' },
    { name: 'rigId', required: true, kind: 'referenceId' },
  ],
  description:
    'Removes one persisted rig record. Unknown rig ids reject unknown-rig.',
}

/** Manual-edit policies shared by curved-armor bind/reflow (G4 follow-up). */
export const CURVED_ARMOR_POLICY_VALUES = ['preserve', 'reject', 'overwrite'] as const

/** `bind-curved-armor`: persist one saved face/cylinder armor binding (G4). */
export const BIND_CURVED_ARMOR_DECLARATION: EditCommandDeclaration = {
  type: 'bind-curved-armor',
  schemaName: 'bindCurvedArmor',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bind-curved-armor' },
    {
      name: 'binding',
      required: true,
      kind: 'jsonRecord',
      description:
        'Full CurvedArmorBinding (version 1): id, childId, supportId, kind (face|cylinder), saved anchor, clearance, offset, twistDegrees, childScale, initialTangent, optional cylinder/dependsOnBindingIds/order/strictAnchorPositions and optional explicit lastGeneratedPlacement baseline. Baseline adoption is explicit (supply lastGeneratedPlacement or manualEditPolicy "overwrite"); by default bind never moves the child and adopts no baseline.',
    },
    {
      name: 'manualEditPolicy',
      required: false,
      kind: 'enum',
      values: CURVED_ARMOR_POLICY_VALUES,
      description:
        'Default "preserve" records the binding without moving the child. "overwrite" explicitly generates and adopts the initial child placement via one reflow in the same undo step; "reject" refuses to bind when the child has an unverified placement.',
    },
  ],
  description:
    'Persists one curved-armor binding in a `curved-armor` procedural recipe with ownership and signature, in one undo step. Locked children reject part-locked; duplicate binding or child ids and over-cap counts reject atomically.',
}

/** `reflow-curved-armor`: reflow all persisted bindings, one undo (G4). */
export const REFLOW_CURVED_ARMOR_DECLARATION: EditCommandDeclaration = {
  type: 'reflow-curved-armor',
  schemaName: 'reflowCurvedArmor',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'reflow-curved-armor' },
    {
      name: 'manualEditPolicy',
      required: false,
      kind: 'enum',
      values: CURVED_ARMOR_POLICY_VALUES,
      description:
        'Default "preserve" keeps drifted or unverified manual placements verbatim without adopting a generated baseline; "reject" refuses on drift; "overwrite" explicitly regenerates over drift.',
    },
  ],
  description:
    'Reflows every persisted curved-armor binding against current support geometry through the shared pure planner, publishing all child transforms and recipe baselines as one undo step. Locked children reject part-locked; anchor/hit/cycle/cap failures reject atomically.',
}

/** `detach-curved-armor`: drop one binding, keeping child transform (G4). */
export const DETACH_CURVED_ARMOR_DECLARATION: EditCommandDeclaration = {
  type: 'detach-curved-armor',
  schemaName: 'detachCurvedArmor',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'detach-curved-armor' },
    {
      name: 'bindingId',
      required: true,
      kind: 'referenceId',
      description: 'Exact stored binding id to remove.',
    },
  ],
  description:
    'Detaches one curved-armor binding, keeping the child transform verbatim, and prunes its recipe when no bindings remain, in one undo step. Unknown binding ids reject unknown-curved-armor-binding; locked children reject part-locked.',
}

/** `pin-curved-armor`: pin a basis-relative manual offset (G4). */
export const PIN_CURVED_ARMOR_DECLARATION: EditCommandDeclaration = {
  type: 'pin-curved-armor',
  schemaName: 'pinCurvedArmor',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'pin-curved-armor' },
    { name: 'bindingId', required: true, kind: 'referenceId' },
    {
      name: 'offset',
      required: true,
      kind: 'vec3',
      description: 'Signed support-basis offset in meters; y is the along-normal component.',
    },
    {
      name: 'twistDegrees',
      required: false,
      kind: 'number',
      description: 'Optional twist around the transported normal; defaults to the binding twist.',
    },
  ],
  description:
    'Pins a manual offset/twist on one binding through withCurvedArmorManualOffset, resetting its drift baseline so the next reflow transports the pinned edit, in one undo step.',
}

/** Supported-aperture modes (G5). */
export const SUPPORTED_APERTURE_MODE_VALUES = ['inset', 'recess', 'passage'] as const
/** Supported bevel profile segment counts (G5). */
export const SUPPORTED_APERTURE_BEVEL_SEGMENTS_VALUES = [1, 2, 3] as const

/** `create-supported-aperture`: cut a bounded aperture in one undo (G5). */
export const CREATE_SUPPORTED_APERTURE_DECLARATION: EditCommandDeclaration = {
  type: 'create-supported-aperture',
  schemaName: 'createSupportedAperture',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'create-supported-aperture' },
    { name: 'partId', required: true, kind: 'referenceId' },
    { name: 'faceId', required: true, kind: 'referenceId' },
    { name: 'mode', required: true, kind: 'enum', values: SUPPORTED_APERTURE_MODE_VALUES },
    {
      name: 'margin',
      required: false,
      kind: 'number',
      description:
        'Positive perpendicular inset from the patch boundary to the aperture lip ring (recess/passage only; defaults to a quarter of the patch inradius).',
    },
    {
      name: 'depth',
      required: false,
      kind: 'number',
      description: 'Positive recess depth along the inward normal (recess mode only).',
    },
    {
      name: 'oppositeFaceId',
      required: false,
      kind: 'referenceId',
      description: 'Explicit parallel opposite face for a closed-mesh passage (mutually exclusive with thickness).',
    },
    {
      name: 'thickness',
      required: false,
      kind: 'number',
      description: 'Positive synthesized rear-loop thickness for a panel passage (mutually exclusive with oppositeFaceId).',
    },
    {
      name: 'bevelWidth',
      required: false,
      kind: 'number',
      minimum: 0,
      description: 'In-plane and along-normal beveled-lip width (0 = sharp lip).',
    },
    {
      name: 'bevelSegments',
      required: false,
      kind: 'enum',
      values: SUPPORTED_APERTURE_BEVEL_SEGMENTS_VALUES,
      description: 'Lip profile segments (1-3), used when bevelWidth > 0.',
    },
  ],
  description:
    'Cuts a single strictly convex planar face with a paint-preserving inset, a capped beveled recess, or a matched-loop passage (no hidden cap) through the G5 pure planner. Validates manifold/winding/clearance/sightlines and locked/hidden/skinned state before publication; one undo step.',
}

/** R11 art-profile library ids, tiers and output kinds (3.28). */
export const ART_PROFILE_ID_VALUES = [
  'deep-space',
  'low-light-survival',
  'retro-industrial',
  'high-contrast-pixel',
  'cinematic-low-poly',
] as const
export const ART_QUALITY_TIER_VALUES = ['full', 'reduced', 'minimal'] as const
export const ART_PROFILE_OUTPUT_VALUES = ['interactive', 'final', 'offline'] as const

/** `apply-art-profile`: apply one versioned presentation profile (R11). */
export const APPLY_ART_PROFILE_DECLARATION: EditCommandDeclaration = {
  type: 'apply-art-profile',
  schemaName: 'applyArtProfile',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'apply-art-profile' },
    {
      name: 'profileId',
      required: false,
      kind: 'enum',
      values: ART_PROFILE_ID_VALUES,
      description:
        'Shipped profile id; omitted performs the explicit legacy bypass (byte-identical document).',
    },
    {
      name: 'tier',
      required: false,
      kind: 'enum',
      values: ART_QUALITY_TIER_VALUES,
      description: 'Requested quality tier (default full).',
    },
    {
      name: 'output',
      required: false,
      kind: 'enum',
      values: ART_PROFILE_OUTPUT_VALUES,
      description:
        'Output kind (default interactive). final/offline refuse any tier downgrade instead of silently substituting.',
    },
    {
      name: 'capabilities',
      required: false,
      kind: 'jsonRecord',
      description:
        'Optional host capability overrides (marchedLocalFog, localFogShafts, particleSoftDepth, contactAOScreen, glow).',
    },
    {
      name: 'dryRun',
      required: false,
      kind: 'boolean',
      description:
        'True plans only, returning the bounded diff/diagnostics receipt on artProfilePlans without mutating or creating an undo entry.',
    },
  ],
  description:
    'Applies one versioned art profile as a single presentation patch through the pure R11 planner, with inspectable diff, inverse patch and quality-tier downgrade diagnostics. final/offline output refuses any downgrade (art-profile-final-tier-unsupported); legacy bypass returns the input document unchanged. One undo step.',
}

/** `bake-path-constraints`: bake one persisted path constraint to pose keys (1.19). */
export const BAKE_PATH_CONSTRAINTS_DECLARATION: EditCommandDeclaration = {
  type: 'bake-path-constraints',
  schemaName: 'bakePathConstraints',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bake-path-constraints' },
    {
      name: 'clipId',
      required: true,
      kind: 'referenceId',
      description: 'Clip to bake into; unknown clips reject unknown-clip.',
    },
    {
      name: 'constraintId',
      required: true,
      kind: 'referenceId',
      description: 'Exact stored PathConstraintRecord id to bake; unknown constraints reject unknown-constraint.',
    },
    {
      name: 'startFrame',
      required: false,
      kind: 'integer',
      minimum: 0,
      description: 'Inclusive bake start frame; defaults to the constraint pathStartFrame or 0.',
    },
    {
      name: 'endFrame',
      required: false,
      kind: 'integer',
      minimum: 0,
      description: 'Inclusive bake end frame; defaults to the clip endFrame.',
    },
    {
      name: 'confirmReplace',
      required: false,
      kind: 'boolean',
      description:
        'Confirm replacing existing pose keys inside the bake range on the constrained subject track (the refusal names their frames). Keys outside the range are always preserved.',
    },
    {
      name: 'toleranceMeters',
      required: false,
      kind: 'number',
      description: 'Positive adaptive positional deviation tolerance in meters (default 0.01).',
    },
    {
      name: 'maxFrameStep',
      required: false,
      kind: 'integer',
      minimum: 1,
      description: 'Max frame gap between baked keys (default 24).',
    },
    {
      name: 'maxRotationStepDegrees',
      required: false,
      kind: 'number',
      description: 'Max adjacent key rotation in degrees (default 45, <= 180).',
    },
    {
      name: 'maxKeys',
      required: false,
      kind: 'integer',
      minimum: 2,
      maximum: 4096,
      description: 'Per-subject baked key budget (default 512, cap 4096); exceeding it refuses the whole bake.',
    },
  ],
  description:
    'Bakes one persisted path constraint over an inclusive frame range into ordinary editable pose keys through the shared path-constraint evaluator and one-undo applier. Existing in-range keys require confirmReplace:true; out-of-range keys are preserved. Baked residuals (maxDeviationMeters, maxRotationStepDegrees, evaluatedFrames, keyFrames) ride pathConstraintBakes. The constraint and route records are retained unchanged.',
}

/** `bake-camera-rig`: bake one rig to ordinary camera keys, one undo (R1). */
export const BAKE_CAMERA_RIG_DECLARATION: EditCommandDeclaration = {
  type: 'bake-camera-rig',
  schemaName: 'bakeCameraRig',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bake-camera-rig' },
    { name: 'rigId', required: true, kind: 'referenceId' },
    {
      name: 'clipId',
      required: false,
      kind: 'referenceId',
      description:
        'Clip to bake into; defaults to the rig clipId scope. Required when the rig is unscoped. Unknown clips reject unknown-clip.',
    },
    {
      name: 'confirmReplace',
      required: false,
      kind: 'boolean',
      description:
        'Confirm replacing existing camera keys inside the rig range (the bake preview names their frames). Locked cameras reject invalid-camera-rig.',
    },
  ],
  description:
    'Bakes one persisted rig to editable camera keys through the shared rig planner in one undo step; the rig source record is retained unchanged, and re-editing it plus re-baking is the only way keys change. Existing in-range keys require confirmReplace:true.',
}

/**
 * M06 layer authoring field vocabularies (mirrors `bakeClipAnimationLayers`,
 * `withAnimationLayerMuted` and `setScalarCurveKeyHandle` in
 * `src/editor/animationLayers.ts` / `animationPose.ts`). Kept dependency-free
 * here so the schema generator can evaluate this module.
 */
export const ANIMATION_LAYER_BAKE_MODE_VALUES = ['replace', 'new-clip'] as const
export const SCALAR_CURVE_HANDLE_SIDE_VALUES = ['in', 'out'] as const
/** Default bake key budget; pinned equal to `MAX_BAKED_LAYER_KEYS` in tests. */
export const MAX_BAKE_ANIMATION_LAYER_KEYS = 16384

/** `set-animation-layer-muted`: persist one clip layer's mute flag (M06). */
export const SET_ANIMATION_LAYER_MUTED_DECLARATION: EditCommandDeclaration = {
  type: 'set-animation-layer-muted',
  schemaName: 'setAnimationLayerMuted',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-animation-layer-muted' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'layerId', required: true, kind: 'referenceId' },
    { name: 'muted', required: true, kind: 'boolean' },
    {
      name: 'dryRun',
      required: false,
      kind: 'boolean',
      description:
        'True returns bounded affected counts (layers, pose/property tracks and keys) on animationLayerDryRuns without mutating or creating an undo entry; refusal reasons ride the summary instead of failing the batch.',
    },
  ],
  description:
    'Sets one animation layer\'s persisted muted flag through withAnimationLayerMuted in one undo step. Unknown clipId rejects unknown-clip and unknown layerId rejects unknown-animation-layer by name; an equivalent mute state is a no-op.',
}

/** `bake-animation-layers`: bake composed base+layer output (M06). */
export const BAKE_ANIMATION_LAYERS_DECLARATION: EditCommandDeclaration = {
  type: 'bake-animation-layers',
  schemaName: 'bakeAnimationLayers',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'bake-animation-layers' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    {
      name: 'newClipId',
      required: false,
      kind: 'stableId',
      description:
        'Stable id of the appended baked clip when mode is new-clip (defaults to "<clipId>-baked"); an existing id rejects duplicate-clip.',
    },
    {
      name: 'name',
      required: false,
      kind: 'clipName',
      description:
        'Display name of the baked clip (defaults to the source name for replace, or "<source name> (baked)" for new-clip).',
    },
    {
      name: 'maxKeys',
      required: false,
      kind: 'integer',
      minimum: 0,
      maximum: 1000000,
      description:
        'Key budget cap on the estimated baked output (defaults to MAX_BAKED_LAYER_KEYS = 16384); exceeding it refuses animation-layer-bake-budget with no partial clip.',
    },
    {
      name: 'mode',
      required: false,
      kind: 'enum',
      values: ANIMATION_LAYER_BAKE_MODE_VALUES,
      description:
        'Decision: "replace" (default, unless newClipId is supplied) replaces the source clip in place with the same id and no layers, so one undo restores them; "new-clip" appends a layer-free baked clip and leaves the source untouched.',
    },
    {
      name: 'dryRun',
      required: false,
      kind: 'boolean',
      description:
        'True returns bounded affected counts and estimated baked key count on animationLayerDryRuns without mutating; key-budget and duplicate-id refusals ride the summary.',
    },
  ],
  description:
    'Bakes the clip\'s composed base + effective animation layers into a layer-free clip through bakeClipAnimationLayers, returning key count, applied layer ids and fractional-frame residuals on animationLayerBakes. Default mode is replace (same clip id, layers removed, one undo restores them); mode "new-clip" (or supplying newClipId) appends a baked clip instead. Unknown clipId rejects unknown-clip, a clip with no layers rejects unknown-animation-layer, an existing target id rejects duplicate-clip, and an estimated key count above maxKeys rejects animation-layer-bake-budget before any clip is produced.',
}

/** `set-scalar-curve-handle`: move one cubic Bézier handle (M06). */
export const SET_SCALAR_CURVE_HANDLE_DECLARATION: EditCommandDeclaration = {
  type: 'set-scalar-curve-handle',
  schemaName: 'setScalarCurveHandle',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'set-scalar-curve-handle' },
    { name: 'clipId', required: true, kind: 'referenceId' },
    { name: 'layerId', required: true, kind: 'referenceId' },
    { name: 'targetKind', required: true, kind: 'enum', values: PROPERTY_LANE_TARGET_KINDS },
    { name: 'targetId', required: true, kind: 'referenceId' },
    { name: 'property', required: true, kind: 'enum', values: PROPERTY_LANE_NAMES },
    {
      name: 'frame',
      required: true,
      kind: 'integer',
      minimum: MIN_KEY_FRAME,
      maximum: MAX_FRAME,
    },
    { name: 'which', required: true, kind: 'enum', values: SCALAR_CURVE_HANDLE_SIDE_VALUES },
    {
      name: 'handleFrame',
      required: true,
      kind: 'number',
      description: 'Requested handle frame; clamped into the monotone neighbour key interval.',
    },
    {
      name: 'handleValue',
      required: true,
      kind: 'number',
      description: 'Requested handle value; clamped into the lane\'s scalar domain.',
    },
    {
      name: 'dryRun',
      required: false,
      kind: 'boolean',
      description:
        'True returns bounded affected counts and refusal codes on animationLayerDryRuns without mutating or creating an undo entry.',
    },
  ],
  description:
    'Moves one incoming or outgoing handle of a key on a layer scalar property lane through setScalarCurveKeyHandle in one undo step: the edited segment becomes cubic (in editions set the previous key\'s easing), handle frames clamp into the monotone neighbour interval and handle values clamp into the property domain. Requires numeric scalar lane with a bounded domain; unknown clipId/layerId/lane/key refuse by name (unknown-clip, unknown-animation-layer, unknown-scalar-curve-lane, unknown-scalar-curve-key), and non-finite handles reject invalid-scalar-curve-handle.',
}

export const EDIT_COMMAND_DECLARATIONS: readonly EditCommandDeclaration[] = [
  ADD_PART_DECLARATION,
  TRANSFORM_PART_DECLARATION,
  CREATE_GROUP_DECLARATION,
  REPARENT_NODE_DECLARATION,
  TRANSFORM_GROUP_DECLARATION,
  SET_WORLD_TRANSFORM_DECLARATION,
  ROTATE_GROUP_DECLARATION,
  ROTATE_NODE_DECLARATION,
  LOOK_AT_DECLARATION,
  OFFSET_ALONG_AXIS_DECLARATION,
  FIT_BETWEEN_DECLARATION,
  ATTACH_TO_NODE_DECLARATION,
  PLACE_ON_FACE_DECLARATION,
  DISTRIBUTE_ALONG_AXIS_DECLARATION,
  ROTATE_AROUND_POINT_DECLARATION,
  ALIGN_AXIS_DECLARATION,
  RESIZE_PART_DECLARATION,
  SET_PART_DECLARATION,
  SET_PIVOT_DECLARATION,
  DELETE_PART_DECLARATION,
  DUPLICATE_PART_DECLARATION,
  FILL_FACE_DECLARATION,
  CREATE_CLIP_DECLARATION,
  UPDATE_CLIP_DECLARATION,
  DELETE_CLIP_DECLARATION,
  SET_KEY_DECLARATION,
  MOVE_KEY_DECLARATION,
  DELETE_KEY_DECLARATION,
  SET_PROPERTY_KEY_DECLARATION,
  REPLACE_PROPERTY_KEYS_DECLARATION,
  DELETE_PROPERTY_KEY_DECLARATION,
  DELETE_PROPERTY_TRACK_DECLARATION,
  CREATE_LAMP_DECLARATION,
  PATCH_LAMP_DECLARATION,
  ATTACH_LAMP_DECLARATION,
  AIM_LAMP_DECLARATION,
  CONVERT_LEGACY_LIGHT_DECLARATION,
  DELETE_LAMP_DECLARATION,
  MAKE_FACE_PAINTABLE_DECLARATION,
  DRAW_FACE_SHAPE_DECLARATION,
  SET_GROUP_PIVOT_DECLARATION,
  CAPTURE_SHARED_RIG_DECLARATION,
  CLEAR_SHARED_RIG_DECLARATION,
  BIND_SKIN_DECLARATION,
  SET_SKIN_WEIGHTS_DECLARATION,
  BIND_PROCEDURAL_CHAIN_DECLARATION,
  TRANSFER_WEIGHTS_DECLARATION,
  REPLACE_COMPONENT_DECLARATION,
  EXCHANGE_WEIGHTED_MODULE_DECLARATION,
  CLOSE_LOOP_DECLARATION,
  REPEAT_NODE_TRACKS_DECLARATION,
  SET_EDGE_LENGTH_DECLARATION,
  SET_FACE_SHADING_DECLARATION,
  CUT_FACE_DECLARATION,
  BEVEL_EDGE_DECLARATION,
  TRANSFORM_PARTS_DECLARATION,
  GROUP_PARTS_DECLARATION,
  WELD_PARTS_DECLARATION,
  LINEAR_ARRAY_DECLARATION,
  RADIAL_ARRAY_DECLARATION,
  RADIAL_GROUP_ARRAY_DECLARATION,
  MIRROR_GROUP_DECLARATION,
  SCATTER_PARTS_DECLARATION,
  CREATE_ARC_DECLARATION,
  LATHE_PROFILE_DECLARATION,
  SWEEP_PROFILE_DECLARATION,
  RECOLOR_FACES_DECLARATION,
  REMAP_SOLID_PALETTE_DECLARATION,
  PAINT_GRADIENT_DECLARATION,
  PAINT_STRIPES_DECLARATION,
  CREATE_MATERIAL_DECLARATION,
  UPDATE_MATERIAL_DECLARATION,
  DELETE_MATERIAL_DECLARATION,
  ASSIGN_MATERIAL_DECLARATION,
  DETACH_MATERIAL_DECLARATION,
  ANIMATE_ROTATION_DECLARATION,
  ANIMATE_ORBIT_DECLARATION,
  ANIMATE_OSCILLATE_DECLARATION,
  ANIMATE_PULSE_DECLARATION,
  SIMPLIFY_PARTS_DECLARATION,
  PACK_PARTS_DECLARATION,
  SET_PRIMITIVE_SEGMENTS_DECLARATION,
  MOVE_VERTICES_DECLARATION,
  PULL_FACE_DECLARATION,
  INSET_FACE_DECLARATION,
  ALIGN_PARTS_DECLARATION,
  SET_DIMENSIONS_DECLARATION,
  LOFT_PROFILE_DECLARATION,
  CREATE_PAINT_SHEET_DECLARATION,
  SET_METADATA_DECLARATION,
  PROJECT_UV_DECLARATION,
  TRANSFORM_UV_DECLARATION,
  SET_ASSET_PROFILE_DECLARATION,
  SET_SHEET_LAYOUT_DECLARATION,
  CREATE_SOCKET_DECLARATION,
  SAVE_CAMERA_DECLARATION,
  SET_PRESENTATION_DECLARATION,
  DRAW_FACE_SHAPES_DECLARATION,
  PAINT_PATTERN_DECLARATION,
  INDUSTRIAL_PANELS_DECLARATION,
  DUPLICATE_GROUP_DECLARATION,
  INSTANCE_GROUP_DECLARATION,
  MAKE_UNIQUE_DECLARATION,
  REFRESH_INSTANCES_DECLARATION,
  SET_INSTANCE_MATERIAL_OVERRIDE_DECLARATION,
  SET_INSTANCE_PAINT_OVERRIDE_DECLARATION,
  CLEAR_INSTANCE_PAINT_OVERRIDE_DECLARATION,
  ALLOCATE_FACE_REGION_DECLARATION,
  RANDOMIZE_VERTICES_DECLARATION,
  TAPER_PART_DECLARATION,
  BEND_PART_DECLARATION,
  TWIST_PART_DECLARATION,
  SHEAR_PART_DECLARATION,
  SMOOTH_PART_DECLARATION,
  DISPLACE_PART_DECLARATION,
  SUBDIVIDE_PART_DECLARATION,
  SHELL_PART_DECLARATION,
  CONFORM_PART_DECLARATION,
  BRIDGE_LOOPS_DECLARATION,
  CONNECT_POINTS_DECLARATION,
  DISTRIBUTE_DETAILS_DECLARATION,
  EXTRUDE_PROFILE_DECLARATION,
  PANELIZE_QUAD_DECLARATION,
  WRAP_AROUND_DECLARATION,
  ADD_MESH_DECLARATION,
  CREATE_SHAPE_DECLARATION,
  UPDATE_ANNULAR_RECIPE_DECLARATION,
  UPDATE_LONGITUDINAL_LOFT_DECLARATION,
  BAKE_RECIPE_DECLARATION,
  UPDATE_RADIAL_ASSEMBLY_DECLARATION,
  CREATE_SURFACE_DECLARATION,
  CREATE_PAIRED_CONTROL_SURFACES_DECLARATION,
  DELETE_GROUP_DECLARATION,
  BULK_EDIT_PARTS_DECLARATION,
  DETAIL_PRESET_DECLARATION,
  SNAP_SOCKETS_DECLARATION,
  GENERATE_HEIGHT_FROM_PAINT_DECLARATION,
  DRAW_HEIGHT_SHAPE_DECLARATION,
  SET_RELIEF_STRENGTH_DECLARATION,
  SET_RELIEF_ENABLED_DECLARATION,
  REMOVE_RELIEF_DECLARATION,
  SET_CAMERA_KEY_DECLARATION,
  REPLACE_CAMERA_KEYS_DECLARATION,
  MOVE_CAMERA_KEY_DECLARATION,
  DELETE_CAMERA_KEY_DECLARATION,
  BIND_CAMERA_DECLARATION,
  DETACH_CAMERA_DECLARATION,
  REMAP_CLIP_TIME_DECLARATION,
  CREATE_BEZIER_ROUTE_DECLARATION,
  MODIFY_BEZIER_ROUTE_DECLARATION,
  DELETE_BEZIER_ROUTE_DECLARATION,
  CREATE_PATH_CONSTRAINT_DECLARATION,
  MODIFY_PATH_CONSTRAINT_DECLARATION,
  DELETE_PATH_CONSTRAINT_DECLARATION,
  CREATE_CAMERA_RIG_DECLARATION,
  MODIFY_CAMERA_RIG_DECLARATION,
  DELETE_CAMERA_RIG_DECLARATION,
  BAKE_CAMERA_RIG_DECLARATION,
  BAKE_PATH_CONSTRAINTS_DECLARATION,
  APPLY_ART_PROFILE_DECLARATION,
  CREATE_SUPPORTED_APERTURE_DECLARATION,
  BIND_CURVED_ARMOR_DECLARATION,
  REFLOW_CURVED_ARMOR_DECLARATION,
  DETACH_CURVED_ARMOR_DECLARATION,
  PIN_CURVED_ARMOR_DECLARATION,
  SET_ANIMATION_LAYER_MUTED_DECLARATION,
  BAKE_ANIMATION_LAYERS_DECLARATION,
  SET_SCALAR_CURVE_HANDLE_DECLARATION,
]

/**
 * Backwards-compatible alias from the lowpoly-modler-7iz.7 slice. The slice
 * now spans the full batch, so this is the same array as
 * {@link EDIT_COMMAND_DECLARATIONS}.
 */
export const SLICE_COMMAND_DECLARATIONS: readonly EditCommandDeclaration[] =
  EDIT_COMMAND_DECLARATIONS

/**
 * Rules the published JSON Schema cannot express. These stay explicit in
 * `editDsl.ts` (shape parsing) and its document-aware callers (existence,
 * locks, keyed parts, frames within a clip) so issue codes and paths are
 * preserved. One or more entries per command type, plus the envelope rule.
 */
export const EDIT_BATCH_RUNTIME_ONLY_RULES: readonly {
  readonly command: string
  readonly rule: string
}[] = [
  {
    command: 'batch',
    rule: 'baseRevision must equal the current committed revision (stale-revision); the schema only bounds it to a safe nonnegative integer.',
  },
  {
    command: 'batch',
    rule: 'includeCompactResult, when present, must be a boolean (invalid-compact-result); only literal true adds the compact result block to a successful result, and omission or false keeps the legacy result shape byte-identical.',
  },
  {
    command: 'batch',
    rule: 'Exact-record checks: vec3/quaternion/point fields reject extra keys, and every numeric component must be finite (JSON Schema `number` cannot express finiteness).',
  },
  {
    command: 'add-part',
    rule: 'parentGroupId, when non-null, must name an existing group in the working document; primitive must be a known PRIMITIVE_KINDS value; partId, when present, is a caller-supplied stable id that must be unused across parts and groups in the working document, checked before any mesh id is created (duplicate-id on partId; the whole batch rolls back), and later commands in the batch may address the new part by it; omitted partId keeps the legacy generated id; segments, when present, must be 8, 16 or 32 and pairs only with cylinder/tube/sphere (invalid-segments); smoothShading, when present, must be a boolean and pairs only with cylinder/tube/sphere (invalid-smooth-shading) — the schema cannot express either pairing.',
  },
  {
    command: 'transform-part',
    rule: 'partId must name an existing part (or one created earlier in the batch); locked parts reject with part-locked, including via ancestors.',
  },
  {
    command: 'create-group',
    rule: 'groupId must be unused across parts and groups; non-null parentGroupId must name an existing group.',
  },
  {
    command: 'reparent-node',
    rule: 'nodeId and non-null parentGroupId must exist, the parent must be a group, and the move must not create a cycle; world placement is preserved. preserveMotion, when present, must be a boolean (invalid-preserve-motion); true additionally converts the moved root rest transform and every one of its own keys across the static frame conversion, leaves descendant-local tracks and all ids untouched, and requires static old and new ancestor chains (animated-parent naming the time-varying ancestor), an invertible new parent (singular-parent) and a positive uniform-scale, shear-free frame conversion (reparent-shear for shear, motion-conversion-unsupported for non-uniform or mirroring scale and non-representable poses); false or omitted keeps the strict legacy behaviour, including keyed-subtree.',
  },
  {
    command: 'transform-group',
    rule: 'groupId must name an existing group; locked descendants reject with part-locked.',
  },
  {
    command: 'set-world-transform',
    rule: 'nodeId must name an existing part or group in the working document (unknown-node; ambiguous part/group ids reject); position is the absolute world pivot position and rotation/scale (when present) are absolute world components with omitted components kept from the current world pose; conversion uses the working parent chain (T(position) * R * S * T(-pivot), pivot preserved) and the reconstructed world matrix must match within relative 1e-6, otherwise transform-not-representable (shear under a rotated non-uniform parent, or a sheared current pose when a component must be borrowed); locked targets reject with part-locked.',
  },
  {
    command: 'rotate-group',
    rule: 'groupId must name an existing group (unknown-group, a part id is the wrong kind); axis must be a finite non-zero vec3 (invalid-axis) and degrees a finite number (invalid-degrees), normalized modulo 360; space local postmultiplies the group rotation about the axis in its own frame, space world premultiplies about the axis through the fixed world pivot (transform-not-representable when no local TRS reconstructs it); locked groups reject with part-locked.',
  },
  {
    command: 'rotate-node',
    rule: 'nodeId must name an existing part or group (unknown-node; ambiguous part/group ids reject); axis must be a finite non-zero vec3 (invalid-axis) and degrees a finite number (invalid-degrees), normalized modulo 360; space local postmultiplies the node rotation about the axis in its own frame, space world premultiplies about the axis through the fixed world pivot (transform-not-representable when no local TRS reconstructs it); locked targets reject with part-locked.',
  },
  {
    command: 'align-axis',
    rule: 'nodeId must name an existing part or group (unknown-node; ambiguous part/group ids reject); axis and target must be finite non-zero vectors (invalid-axis), normalized by the handler; the shortest world rotation taking the node axis direction to the target is applied about the fixed world pivot (antiparallel targets use the deterministic least-aligned-canonical perpendicular fallback), converted through the working hierarchy and verified by reconstruction (transform-not-representable when the current world pose or the target is sheared/degenerate in parent space); locked targets reject with part-locked.',
  },
  {
    command: 'look-at',
    rule: 'nodeId must name an existing part or group (unknown-node; ambiguous part/group ids reject) and targetNodeId (when present) an existing node whose world pivot is the target; exactly one of target/targetNodeId (invalid-target for both, missing-field for neither, invalid-target for a target coincident with the node world pivot); forward and up are finite non-zero node-local axes (invalid-axis) and must be perpendicular after normalization (invalid-axis on up); worldUp is a finite non-zero world hint orthogonalized against the aim direction with the least-aligned canonical fallback when parallel; conversion uses the working hierarchy about the fixed world pivot and verifies by reconstruction (transform-not-representable when the current world pose or target pose is sheared/degenerate in parent space); position and scale are preserved; locked targets reject with part-locked.',
  },
  {
    command: 'offset-along-axis',
    rule: 'nodeId must name an existing part or group (unknown-node; ambiguous part/group ids reject); axis must be a finite non-zero vector (invalid-axis) and distance a finite signed number in scene units (invalid-distance; zero is a no-op); the offset is applied in the node local frame through the world conversion helper — world displacement equals the parent-transformed local offset — with the reconstructed world matrix verified within relative 1e-6 (transform-not-representable for sheared/degenerate parent chains); rotation, scale and pivot are preserved; locked targets reject with part-locked.',
  },
  {
    command: 'fit-between',
    rule: 'nodeId must name an existing part (unknown-part; a centered primitive whose local bounds centre sits on its pivot — off-center parts reject transform-not-representable); axis must be a finite non-zero canonical-aligned vector (invalid-axis); from/to must be finite distinct world points (invalid-target when coincident); the measured local extent along the axis must be positive (zero-extent); only that dimension is scaled (other dimensions of the world scale are preserved) and the part is rotated about its pivot to the endpoint direction through the working hierarchy, verified by reconstruction within relative 1e-6 (transform-not-representable for sheared/degenerate parent chains); locked parts reject with part-locked.',
  },
  {
    command: 'attach-to-node',
    rule: 'nodeId must name an existing part or group (unknown-node; ambiguous part/group ids reject) and parentGroupId an existing group in the working document (unknown-group; a part id rejects invalid-parent); attaching a group under itself or a descendant rejects reparent-cycle, a keyed subtree rejects keyed-subtree, and the conversion follows the reparent hierarchy checks (singular-parent / reparent-shear when the new parent transform cannot represent the preserved world pose within relative 1e-6); offset is the child pivot position in the new parent frame (default the parent pivot itself); preserveWorld (default true) keeps world rotation/scale, false keeps local rotation/scale verbatim; locked children reject with part-locked.',
  },
  {
    command: 'place-on-face',
    rule: 'nodeId must name an existing part (unknown-part; a group id is the wrong kind) and exactly one face target must be supplied: faceId naming an existing face, or faceRef {partId, name} resolving by exact primitive suffix membership on that part (unknown-face; both forms reject with invalid-face-reference, as in fill-face); the face owner must differ from the moving part (invalid-target self-target); axis (when present) must be a finite non-zero vector (invalid-axis) and gap a finite number >= 0 (invalid-distance); degenerate faces (zero area/collinear) reject unsupported-geometry; the part is rotated about its pivot so the contact axis aligns anti-parallel to the world face normal and translated so the measured contact extent sits gap above the facet plane, converted through the working hierarchy and verified by reconstruction within relative 1e-6 (transform-not-representable for sheared/degenerate chains); locked parts reject with part-locked and keyed parts with keyed-target.',
  },
  {
    command: 'distribute-along-axis',
    rule: 'nodeIds must hold 2-64 distinct existing part/group ids in distribution order (invalid-node-ids; unknown-node per invalid member, ambiguous part/group ids reject); from/to must be finite distinct world points (invalid-target); every member is preflighted like transform-parts (locked members part-locked and hidden parts part-hidden at nodeIds[i]) and converted through the working hierarchy preserving world rotation/scale, verified by reconstruction within relative 1e-6 (transform-not-representable for sheared/degenerate members) — any failure rejects the whole batch with no partial edits; first/last pivots land exactly on from/to.',
  },
  {
    command: 'rotate-around-point',
    rule: 'nodeId must name an existing part or group (unknown-node; ambiguous part/group ids reject); axis must be a finite non-zero world vector (invalid-axis) and degrees a finite number (invalid-degrees), normalized modulo 360, and center a finite world point (invalid-target); the node pivot and orientation both orbit about the axis through center (world-space translated axis-angle), preserving pivot-to-center radius and world scale, converted through the working hierarchy and verified by reconstruction within relative 1e-6 (transform-not-representable for sheared/degenerate parent chains); locked targets reject with part-locked.',
  },
  {
    command: 'resize-part',
    rule: 'partId must exist; locked parts reject with part-locked.',
  },
  {
    command: 'set-part',
    rule: 'partId must exist; locked parts reject with part-locked.',
  },
  {
    command: 'set-pivot',
    rule: 'partId must exist; keyed parts reject with keyed-target and locked parts with part-locked.',
  },
  {
    command: 'delete-part',
    rule: 'partId must exist; locked parts reject with part-locked; deleting cleans up keyed tracks and texture ownership.',
  },
  {
    command: 'delete-group',
    rule: 'groupId must name an existing group (unknown-group; a part id rejects with a distinct message). Default empty-only: locked group ids reject with part-locked; a group with any direct child part or group rejects with group-not-empty; a group with authored keys rejects with keyed-target; a Shared Rig control rejects with delete-group-rig-member; a linked-instance source, copy root or mapped node rejects with linked-instance. subtree:true removes nested groups, parts, tracks and unlocked keys but requires previewRevision equal to baseRevision (stale-preview/invalid-preview-revision otherwise) and rejects any locked descendant with part-locked, a Shared Rig control anywhere in the subtree with delete-group-rig-member, or a linked-instance node with linked-instance. Refusals leave the whole batch untouched; one undo step.',
  },
  {
    command: 'duplicate-part',
    rule: 'partId must exist and newPartId must be unused across parts and groups; reading a locked source is allowed because the copy gets fresh ids.',
  },
  {
    command: 'bulk-edit-parts',
    rule: 'scope must hold exactly one of partIds (1-256 unique stored ids) or groupId; includeDescendants requires groupId; nameFilter kind is exact/prefix/suffix/contains with a nonblank value of at most 120 code points. Scope resolves in document order (explicit ids reordered), unknown ids reject unknown-part at scope.partIds[i], unknown group scopes unknown-group, and more than 256 matches part-scope-too-large. previewRevision must be present and equal baseRevision (stale-preview/invalid-preview-revision). Every matched part must be unlocked with part-locked; a transform patch also requires every matched part visible (part-hidden). Linked-instance copy descendants reject with linked-instance unless the patch is material-only. An empty match is a no-op; one undo step.',
  },
  {
    command: 'fill-face',
    rule: 'Exactly one face target: faceId naming an existing face, or faceRef {partId, name} resolving by exact primitive suffix membership on that part at command time (unknown-part / unknown-face; both forms reject with invalid-face-reference; no revision parsing or index fallback). Locked owning parts reject with part-locked.',
  },
  {
    command: 'create-clip',
    rule: 'clipId must be unused; omitted endFrame defaults to 24 and omitted loop to false.',
  },
  {
    command: 'update-clip',
    rule: 'clipId must name an existing clip (or one created earlier in the batch).',
  },
  {
    command: 'delete-clip',
    rule: 'clipId must name an existing clip; deleting removes its tracks.',
  },
  {
    command: 'set-key',
    rule: 'poseRotation quaternion norm must be finite and greater than 1e-8; clipId/nodeId must exist and frame must lie within the clip endFrame; omitted scale keeps the rest scale.',
  },
  {
    command: 'move-key',
    rule: 'clipId/nodeId must exist, a key must exist at fromFrame, and toFrame must lie within the clip endFrame.',
  },
  {
    command: 'delete-key',
    rule: 'clipId/nodeId must exist and a key must exist at frame.',
  },
  {
    command: 'set-property-key',
    rule: 'clipId must name an existing clip (unknown-clip); (targetKind,targetId,property) must resolve through the allowlisted registry (node.visible, material.emissiveStrength/emissive/opacity/tint, light enabled/visible/color/intensity/range/innerAngleDegrees/outerAngleDegrees/shadowEnabled/shadowWeight/width/height) and the target must exist in the working document — node targetIds via parts/groups (unknown-node), material targetIds via materials (unknown-material), light targetIds via typed lamps (unknown-lamp); mismatched kind/property pairs reject (invalid-property-lane), including kind-inapplicable light fields (angles on non-spot, range on directional, width/height on non-rectangular). Values are absolute and domain-checked per descriptor (emissiveStrength 0-32, opacity 0-1, RGB channels 0-1, visible boolean; invalid-property-value), frames must lie within the clip (frame-out-of-range), and easing is continuous-only (invalid-property-easing). Opacity keys on a material with alphaMode OPAQUE reject with guidance (invalid-property-opacity-mode). Rewriting an identical key is a no-op. Read back with the property-keys query (effective value, source and rest at a frame). One undo step.',
  },
  {
    command: 'replace-property-keys',
    rule: 'Selector/value/frame checks mirror set-property-key. keys must hold 1-1024 entries with distinct frames (invalid-property-keys); the whole lane is replaced atomically and an equivalent replacement is a no-op. One undo step.',
  },
  {
    command: 'delete-property-key',
    rule: 'Selector checks mirror set-property-key; the lane and a key at frame must exist (invalid-property-lane). Deleting the final key removes the lane. One undo step.',
  },
  {
    command: 'delete-property-track',
    rule: 'Selector checks mirror set-property-key; the lane must exist (invalid-property-lane). One undo step.',
  },
  {
    command: 'create-lamp',
    rule: 'kind must be point/spot/directional/rectangular; lampId when supplied must be unused (duplicate-id), else the next free `${kind}-N` allocates. parentNodeId/aimTargetNodeId must resolve to existing parts/groups (unknown-node); aim target equal to the parent rejects invalid-lamp as cyclic. Kind defaults fill omitted fields (spot range 12, cone 12/30); explicit fields validate per kind (range > 0 non-directional, 0 <= inner <= outer < 90 spot-only, width/height > 0 rectangular-only, intensity >= 0, color byte triple, shadowWeight 0-1; invalid-lamp). preserveWorld true (or any worldPosition/worldRotation) derives the local pose through the sampled parent inverse and orientation chain; singular parents reject invalid-lamp. The shared eight-slot budget (legacy points + enabled typed locals) rejects overflow invalid-lamp — a ninth local is never silently dropped. One undo step; read back with the lamps query.',
  },
  {
    command: 'patch-lamp',
    rule: 'lampId must name an existing typed lamp (unknown-lamp). At least one patch field or preset is required. preset merges under explicit fields with kind-inapplicable preset fields filtered; explicit inapplicable fields reject invalid-lamp. aimTargetNodeId null clears aiming and aimOffset; aimOffset requires an aim target. The candidate validates as a whole (cone order, references, slot budget). One undo step.',
  },
  {
    command: 'attach-lamp',
    rule: 'lampId must exist (unknown-lamp); parentNodeId null means world, otherwise an existing part/group (unknown-node). preserveWorld defaults true: the evaluated world pose is preserved through the new parent sampled inverse, rejecting singular/unresolved definitions invalid-lamp; false keeps the authored local pose. Aiming at the new parent rejects invalid-lamp as cyclic. One undo step; a parented lamp travels with its parent with no transform keys on the lamp.',
  },
  {
    command: 'aim-lamp',
    rule: 'lampId must exist (unknown-lamp); aimTargetNodeId must resolve (unknown-node) and differ from the lamp parent (cyclic rejects invalid-lamp); null clears aiming. aimOffset is in target-parent space and requires a target. One undo step.',
  },
  {
    command: 'convert-legacy-light',
    rule: 'legacyId must name an existing legacy presentation point light (unknown legacy rejects invalid-lamp); kind defaults point, spot adds a cone. The legacy slot is freed in the same transaction (budget-neutral): colour/intensity/range carry over exactly, preset/explicit patch fields apply to the converted record, parent/aim references resolve (unknown-node), and preserveWorld converts the legacy world position through the parent inverse (singular rejects invalid-lamp). One undo step.',
  },
  {
    command: 'delete-lamp',
    rule: 'lampId must exist (unknown-lamp). The record and every light property lane targeting it in all clips are removed atomically. One undo step.',
  },
  {
    command: 'animate-rotation',
    rule: 'clipId must name an existing clip (unknown-clip) and nodeId an existing part or group (unknown-node) in the working document, so an earlier create-clip/update-clip counts; endFrame must lie within the clip endFrame (frame-out-of-range on endFrame) and after startFrame (invalid-animate-range at shape validation). turns must be finite, non-zero and within ±512 (invalid-turns); the phase, when present, must be finite (invalid-phase); onConflict, when present, must be reject or overwrite (invalid-rotation-conflict) defaulting to reject. The rest pose is the node\'s current local position+rotation at apply time; each baked key stores the rest position verbatim and axisQuat(axis, phaseDegrees + 360*turns*(frame-start)/(end-start)) * restRotation with no scale. Sampling: requiredSteps = ceil(|360*turns| / 90); a range shorter than requiredSteps rejects with animate-rotation-range-too-short on endFrame, more than 2048 generated keys (steps+1, endpoints included) reject with animate-rotation-key-cap on turns, and exact start/end keys are always baked. Existing in-range keys on the (clip,node) track reject by default with animate-rotation-conflict on startFrame (message carries the count and first frame) and the whole batch rolls back; onConflict overwrite replaces only the in-range keys. Integer turns close the loop as rotations (endpoint equals the start rotation up to quaternion sign); fractional turns end elsewhere (loop jump). Animation authoring bypasses the part lock policy exactly like set-key.',
  },
  {
    command: 'animate-orbit',
    rule: 'clipId must name an existing clip (unknown-clip) and every nodeIds entry an existing part or group (unknown-node on nodeIds[i]) in the working document; endFrame must lie within the clip endFrame (frame-out-of-range) and after startFrame (invalid-animate-range at shape validation). nodeIds must hold 1-64 distinct ids (invalid-node-ids); cycles must be finite, non-zero and within ±512 (invalid-cycles); phaseCycles/staggerCycles, when present, must be finite (invalid-phase-cycles / invalid-stagger-cycles); alignRotation, when present, must be a boolean (invalid-align-rotation) and defaults to true; onConflict must be reject or overwrite (invalid-motion-conflict) defaulting to reject. Target i phase = phaseCycles + i*staggerCycles; theta = 360*(cycles*p+phase) degrees with p=(frame-start)/(end-start); position = pivot + R_axis(theta)*(restPosition-pivot) in parent-local space; rotation = axisQuat(axis,theta)*restRotation when alignRotation, else the rest rotation verbatim; no scale is stored. Sampling: steps = ceil(|360*cycles|/90); range shorter than steps rejects with animate-orbit-range-too-short on endFrame, more than 2048 keys per target rejects with animate-orbit-key-cap on cycles, more than 8192 keys across all targets rejects with animate-total-key-cap on nodeIds (all preflighted before any track is written). Any existing in-range key on any target track rejects the whole batch by default with animate-orbit-conflict on startFrame (message names the node, count and first frame); onConflict overwrite replaces only in-range keys per target. Integer cycles close the loop for any phase; fractional cycles end elsewhere. Animation authoring bypasses the part lock policy exactly like set-key.',
  },
  {
    command: 'animate-oscillate',
    rule: 'clipId/nodeIds/endFrame/range checks mirror animate-orbit (unknown-clip, unknown-node on nodeIds[i], frame-out-of-range, invalid-animate-range, invalid-node-ids 1-64 distinct). direction must be a finite vec3 with nonzero length (invalid-direction; normalized at apply time); amplitude must be finite and >= 0 (invalid-amplitude); cycles finite, non-zero, within ±128 (invalid-cycles); phaseCycles/staggerCycles finite when present (invalid-phase-cycles / invalid-stagger-cycles); onConflict reject/overwrite (invalid-motion-conflict) defaulting to reject. Target i position = restPosition + dirHat*amplitude*sin(2*pi*(cycles*p+phase_i)) in parent-local space; rotation is the rest rotation verbatim and no scale is stored. Sampling: steps = ceil(|cycles|*SAMPLES_PER_CYCLE) with SAMPLES_PER_CYCLE=16; range shorter than steps rejects with animate-oscillate-range-too-short, more than 2048 keys per target with animate-oscillate-key-cap, more than 8192 total with animate-total-key-cap (preflighted before any write). Conflicts reject the whole batch by default with animate-oscillate-conflict; overwrite replaces only in-range keys per target. Integer cycles close the loop for any phase. Animation authoring bypasses the part lock policy exactly like set-key.',
  },
  {
    command: 'animate-pulse',
    rule: 'clipId/nodeIds/endFrame/range checks mirror animate-orbit (unknown-clip, unknown-node on nodeIds[i], frame-out-of-range, invalid-animate-range, invalid-node-ids 1-64 distinct). amplitude must be finite and in [0,1) — values >= 1 reject with invalid-pulse-amplitude because the scale factor would hit zero or flip sign; cycles finite, non-zero, within ±128 (invalid-cycles); phaseCycles/staggerCycles finite when present (invalid-phase-cycles / invalid-stagger-cycles); onConflict reject/overwrite (invalid-motion-conflict) defaulting to reject. Target i key scale = restScale * (1+amplitude*sin(2*pi*(cycles*p+phase_i))) on every axis, stored on the key (PoseKey.scale); position/rotation stay at rest verbatim. Playback and GLB export resolve a key without scale to the node rest scale and interpolate scale linearly, so pulses compose with older bare keys. Sampling: steps = ceil(|cycles|*SAMPLES_PER_CYCLE) with SAMPLES_PER_CYCLE=16; range shorter than steps rejects with animate-pulse-range-too-short, more than 2048 keys per target with animate-pulse-key-cap, more than 8192 total with animate-total-key-cap (preflighted before any write). Conflicts reject the whole batch by default with animate-pulse-conflict; overwrite replaces only in-range keys per target. Integer cycles close the loop for any phase. Animation authoring bypasses the part lock policy exactly like set-key.',
  },
  {
    command: 'make-face-paintable',
    rule: 'Exactly one face target: faceId naming an existing face, or faceRef {partId, name} resolving by exact primitive suffix membership on that part at command time (unknown-part / unknown-face; both forms reject with invalid-face-reference; no revision parsing or index fallback). Locked owning parts reject with part-locked.',
  },
  {
    command: 'draw-face-shape',
    rule: 'Exactly one face target: faceId naming an existing paintable face, or faceRef {partId, name} resolving by exact primitive suffix membership on that part at command time (unknown-part / unknown-face; both forms reject with invalid-face-reference). Filled shapes clip to the face UV coverage and paint window at apply time; locked owning parts reject with part-locked.',
  },
  {
    command: 'set-group-pivot',
    rule: 'groupId must name an existing group (unknown-group; a part id is the wrong kind); locked groups and locked descendants reject with part-locked, keyed groups with keyed-target, and an unrepresentable compensation with pivot-not-representable; an identical pivot is a no-op.',
  },
  {
    command: 'capture-shared-rig',
    rule: 'rootGroupId must name an existing top-level group (unknown-group, or invalid-rig-root for a part or a nested group); exportNamespace must match the editor shared-rig name grammar (invalid-rig-namespace); a differing existing declaration rejects with shared-rig-exists unless replace is true, and replacement under the existing namespace rejects with invalid-rig-namespace; an identical recapture is a no-op.',
  },
  {
    command: 'clear-shared-rig',
    rule: 'Removes only the declaration; clearing an absent declaration is a no-op.',
  },
  {
    command: 'bind-skin',
    rule: 'partId must name an existing part (unknown-part); locked parts reject with part-locked. Rows must be 1..2048 exact {vertexId, influences[{bindingName, weight}]} records with finite weights (invalid-skin-row); duplicate vertex rows, unknown vertices/bindings and a missing Shared Rig reject with invalid-skin-bind; rebinding a differing family stamp without adoptFamilyRevision rejects with invalid-skin-bind. One committed revision per accepted bind; a replayed batch rejects stale-revision first.',
  },
  {
    command: 'set-skin-weights',
    rule: 'partId must name an existing part (unknown-part) with registered bindings; locked parts reject with part-locked and lockedVertexIds are never changed. mode rigid requires bindingName, two-joint requires bindingA/bindingB and weightA in (0,1), envelope requires radius > 0 (invalid-skin-weights); unknown bindings/vertices and uncovered provenance reject with invalid-skin-weights. Envelope segments are derived from the document rig joint segments, never caller geometry.',
  },
  {
    command: 'bind-procedural-chain',
    rule: 'partId must name an existing recipe-owned longitudinal-loft part (unknown-part, invalid-procedural-chain without a matching recipe); locked parts reject with part-locked. Topology/ownership is re-verified against the persisted recipe at planning; a count or provenance mismatch rejects with invalid-procedural-chain and no rows are guessed.',
  },
  {
    command: 'transfer-weights',
    rule: 'sourcePartId/targetPartId must name existing parts (unknown-part); a viewState-locked targetPartId rejects with part-locked (the source is read-only and a locked source does not block). Distinctness and every other transfer refusal surface as invalid-weight-transfer. maxDistance must be finite > 0 and minNormalDot finite in [-1,1] (invalid-weight-transfer); the source must be skinned and the plan revalidates family stamps (adoptFamilyRevision) before any row lands.',
  },
  {
    command: 'replace-component',
    rule: 'slotId must name a Shared Rig slot (unknown-slot) and sourceRootId, when supplied, an existing same-document group or part root (unknown-group when absent from both; a part root is accepted exactly as the planner accepts it). A viewState-locked sourceRootId or slot occupant rejects with part-locked, as does a planner locked-node. Source identity/revision pins reject stale-source; role/socket/prefix mismatches reject with the component-replacement diagnostics surfaced as invalid-component-replacement. Cross-document sources are picker-only; no path field exists.',
  },
  {
    command: 'exchange-weighted-module',
    rule: 'slotId must name a Shared Rig slot (unknown-slot, including a planner missing-slot) and sourceRootId an existing same-document donor group or part root (unknown-group when absent from both). A viewState-locked sourceRootId or slot occupant rejects with part-locked. Stale source pins reject stale-source (field sourceRootId at extraction). Every other extraction/exchange diagnostic surfaces as invalid-weighted-module. Installed skins keep source rows under fresh part ids in one committed revision.',
  },
  {
    command: 'close-loop',
    rule: 'clipId must name an existing clip (unknown-clip) whose working-document loop flag is enabled (clip-not-looping), so an earlier update-clip in the batch counts; already-closed and empty looping clips are no-ops.',
  },
  {
    command: 'repeat-node-tracks',
    rule: 'Require a pre-existing looping source, a fresh looped target created in this transaction and distinct closed local tracks. Enforce safe duration, 2048 keys per track and 8192 per command.',
  },
  {
    command: 'set-edge-length',
    rule: 'partId must name an existing part (unknown-part); locked parts reject with part-locked and hidden parts with part-hidden, mirroring the editor Edge Length action; both vertexIds must exist on the part (unknown-vertex) and form one edge (unknown-edge); length must be finite and positive (invalid-edge-length), and a length collapsing or flipping a neighbour also rejects with invalid-edge-length. Resizing to the current length is a no-op.',
  },
  {
    command: 'set-face-shading',
    rule: 'partId must name an existing part (unknown-part); locked parts reject with part-locked and hidden parts with part-hidden; an explicit faceIds list must be nonempty and unique (invalid-face-ids) with every id on the part (unknown-face), while omission selects every face, and a part with no faces rejects with invalid-face-ids; smoothShading must be a boolean (invalid-smooth-shading). Setting the already-authored flag everywhere is a no-op.',
  },
  {
    command: 'cut-face',
    rule: 'partId must name an existing part (unknown-part) and faceId one of its faces (unknown-face); locked parts reject with part-locked and hidden parts with part-hidden; direction must be 0 or 1 (invalid-cut-direction) and fraction must lie in the inclusive 0.05-0.95 range (invalid-cut-fraction); ineligible topology or geometry rejects with ineligible-cut and a non-affine or unsupported paint mapping with unsupported-paint-mapping.',
  },
  {
    command: 'bevel-edge',
    rule: 'partId must name an existing part (unknown-part); locked parts reject with part-locked and hidden parts with part-hidden, mirroring the editor Bevel Edge action; both vertexIds must exist on the part (unknown-vertex) and form one edge (unknown-edge); width must be finite and positive (invalid-bevel-width) and segments must be 1, 2 or 3 (invalid-segments); ineligible topology, width or geometry rejects with ineligible-bevel, a non-affine paint mapping with unsupported-paint-mapping, and strip paint allocation failure with paint-allocation-failed. The bevel is planned on the candidate document, so an allocation failure publishes nothing.',
  },
  {
    command: 'transform-parts',
    rule: 'partIds must be a unique list of at least two stored part ids (invalid-part-ids; unknown-part or a group id at the offending index); locked members reject with part-locked and hidden members with part-hidden on partIds[i], mirroring the shared viewport gizmo; translation/rotation/scale are strict finite records (invalid-transform), rotation defaults to identity and scale to unit multipliers, and at least one delta field is required. The delta is T(c+t) * R * S * T(-c) about the combined world-bounds centre c; a translation-only delta uses the move planner and preserves each part rotation and signed scale, while a singular or shear-producing result for any member rejects the whole batch with transform-not-representable. Keyed parts follow the transform lock rules: rest transforms may move and clips are preserved.',
  },
  {
    command: 'group-parts',
    rule: 'partIds must be a unique sibling list of at least two stored part ids (invalid-part-ids; unknown-part or a group id at the offending index); groupId must be a fresh stable id unused across parts and groups (duplicate-id) and name must be nonblank at most 120 code points. Locked members reject with part-locked on partIds[i]; non-sibling members reject with not-siblings. The new group keeps an identity local matrix with its pivot at the group centre so children keep their world placement; keyed members keep their tracks because local transforms are unchanged.',
  },
  {
    command: 'weld-parts',
    rule: 'partIds must be a unique sibling list of at least two stored part ids (invalid-part-ids; unknown-part or a group id at the offending index) and destinationId must be one of them (invalid-destination). Locked members reject with part-locked and hidden members with part-hidden on partIds[i]; non-siblings reject with not-siblings and directly keyed members with keyed-target. Unsupported solids, disconnected or contact-only exteriors and surface-mapping failures reject with ineligible-weld, bake allocation failures with paint-allocation-failed, worker/kernel failures with weld-failed, aborts with weld-cancelled and deadline/worker-timeout expiry with weld-timeout; every failure discards the whole batch. Weld runs only on the asynchronous desktop path: the synchronous execute API rejects it with weld-async-required. The rebuilt exterior is flat and single-sided; destination id, transform, pivot and parent are preserved and the other inputs are consumed.',
  },
  {
    command: 'linear-array',
    rule: 'partId must name an existing part in the working document (unknown-part; sequential semantics: a source created earlier in the batch counts, a source deleted earlier does not). A locked source or a locked ancestor group rejects with part-locked on partId. count must be a safe integer in 1..256 (invalid-count) and includeSource, when present, a boolean (invalid-source-inclusion); offset is a strict finite vec3 (invalid-transform) and a stepped position that overflows to non-finite rejects with invalid-transform on offset. Generated ids `${idPrefix}-${step}` must be unused across parts and groups in the working document (duplicate-id on idPrefix) and at most 128 characters (invalid-id on idPrefix); the prefix itself is never created. Copies follow duplicate-part semantics (fresh part/vertex/face/texture ids, independent atlas regions and paint, no animation tracks), keep the source parent, rotation, scale and pivot, sit at source position + step*offset (parent-local), and are named `${source name} ${step}`. Before any copy is created the command preflights the shared expansion budgets: faces copied by this command against MAX_EXPANSION_FACES_PER_COMMAND, and generated parts/faces/work (parts+faces+vertices) summed with every earlier command in the batch (ordinary add/duplicate commands included) against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on count and publishes nothing. Count 1 with includeSource true creates no copies and is a no-op.',
  },
  {
    command: 'radial-array',
    rule: 'partId must name an existing part in the working document (unknown-part; sequential semantics as for linear-array). A locked source or locked ancestor group rejects with part-locked on partId. axis must be x, y or z (invalid-axis); pivot is a strict finite vec3 (invalid-transform) and a computed position or rotation that overflows to non-finite rejects with invalid-transform on pivot. sweepDegrees must be finite with |sweepDegrees| <= 360 (invalid-sweep); phaseDegrees, when present, must be finite (invalid-phase) and alignRotation, when present, a boolean (invalid-rotation-alignment) defaulting to true; count must be a safe integer in 1..256 (invalid-count) and includeSource, when present, a boolean (invalid-source-inclusion). Endpoint rule: total steps is count (includeSource, the default) or count+1 (source uncounted); a complete circle (|sweepDegrees| = 360) divides the sweep by total steps so the last copy stops one step short of the seam and never duplicates the first position, while a partial arc divides by total steps - 1 so both endpoints are inclusive; step k sits at pivot + axisRotation(phaseDegrees + k*stepAngle) * (source position - pivot) in the source parent space, the included source itself is never moved, and a source at the pivot (radius zero) stacks copies at the pivot with alignment still rotating them. Generated ids `${idPrefix}-${step}` must be unused across parts and groups (duplicate-id on idPrefix) and at most 128 characters (invalid-id on idPrefix); the prefix itself is never created. Copies follow duplicate-part semantics (fresh ids, independent paint, no animation tracks), keep the source parent, scale and pivot, are named `${source name} ${step}`, and take rotation axisRotation(stepAngle) * sourceRotation when alignRotation is true or the source rotation verbatim when false. Before any copy is created the command preflights the shared expansion budgets exactly as linear-array does; over-budget rejects with expansion-budget-exceeded on count and publishes nothing. Count 1 with includeSource true creates no copies and is a no-op.',
  },
  {
    command: 'radial-group-array',
    rule: 'groupId must name an existing group in the working document (unknown-group; a part id is the wrong kind; sequential semantics: a group created earlier in the batch counts). The source subtree follows the instance-group guards: any locked node or locked ancestor rejects part-locked on groupId, authored keys anywhere in the subtree reject keyed-subtree on groupId, Shared Rig controls reject duplicate-group-rig-member on groupId, and non-finite node transforms reject invalid-transform on groupId. axis must be x, y or z (invalid-axis); pivot is a strict finite vec3 (invalid-transform) and a computed copy position or rotation that overflows to non-finite rejects with invalid-transform on pivot. sweepDegrees must be finite with |sweepDegrees| <= 360 (invalid-sweep); phaseDegrees, when present, must be finite (invalid-phase) and alignRotation, when present, a boolean (invalid-rotation-alignment) defaulting to true; count must be a safe integer in 1..256 (invalid-count), includeSource, when present, a boolean (invalid-source-inclusion) and linked, when present, a boolean (invalid-link-mode). Endpoint rule mirrors radial-array exactly: total steps is count (includeSource, the default) or count+1 (source uncounted); a complete circle (|sweepDegrees| = 360) divides the sweep by total steps so the last copy stops one step short of the seam and never duplicates the first position, while a partial arc divides by total steps - 1 so both endpoints are inclusive; copy-root step k sits at pivot + axisRotation(phaseDegrees + k*stepAngle) * (source root position - pivot) in the source parent space, the included source group is never moved, and a source root at the pivot (radius zero) stacks copies at the pivot with alignment still rotating them. Generated node ids `${idPrefix}-${step}-${sourceId}` (copy root included) from placement ids `${idPrefix}-${step}` must be unused across parts and groups (duplicate-id on idPrefix) and at most 128 characters (invalid-id on idPrefix); the prefix itself is never created. Copies follow duplicate-group semantics (fresh part/vertex/face/texture ids, independent atlas regions with copied paint, no animation tracks); copy roots are parented under the source root parent and named `${source root name} ${step}`, descendants `${source name} copy`, and copy-root rotation is axisRotation(stepAngle) * sourceRotation when alignRotation is true or the source rotation verbatim when false (descendants keep their source parent-local transforms). With linked:true each copy additionally records a source link exactly as instance-group. Before any copy is created the command preflights the shared expansion budgets over all copies together (faces against MAX_EXPANSION_FACES_PER_COMMAND; generated parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH); over-budget rejects with expansion-budget-exceeded on count, naming the copy count and per-copy part/face/vertex totals, and publishes nothing. Count 1 with includeSource true creates no copies and is a no-op.',
  },
  {
    command: 'mirror-group',
    rule: 'groupId must name an existing group in the working document (unknown-group; a part id is the wrong kind; sequential semantics: a group created earlier in the batch counts). axis must be x, y or z (invalid-axis). The mirror plane is the named axis plane through the origin of the source root group\'s parent space — a point in that parent space maps to itself with its axis coordinate negated — and the mirrored root is parented under that same parent. Every descendant node (root group first, then descendant groups DFS pre-order, then parts in document order) is remapped to `${idPrefix}-${sourceId}`: collisions with existing nodes or within the generated set reject with duplicate-id on idPrefix, and a generated id over 128 characters rejects with invalid-id on idPrefix (both preflighted before any copy); the prefix itself is never created. Names: the mirrored root takes the optional name or `${source name} mirror`; every other mirrored node is `${source name} mirror`. Policy, all preflighted with the document unchanged on rejection: any locked node in the subtree (root, descendant group or part) or a locked ancestor of the source root rejects with part-locked on groupId; any part or group in the subtree with authored keys in any clip rejects with keyed-subtree on groupId (keys are never copied or dropped silently); any Shared Rig control in the subtree rejects with mirror-group-rig-member on groupId. Non-finite node transforms or a zero part scale reject with invalid-transform on groupId. Copied parts follow mirror-part semantics (fresh part/vertex/face/texture ids, independent atlas regions with source pixels, reflected position/pivot, conjugated rotation, kept scale, reversed face loops with UVs paired to corners, no animation tracks) under remapped parents. Before creating anything the command preflights the shared expansion budgets over the whole subtree (faces against MAX_EXPANSION_FACES_PER_COMMAND; generated parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH); over-budget rejects with expansion-budget-exceeded on groupId. An empty group mirrors to a single empty mirrored group.',
  },
  {
    command: 'scatter-parts',
    rule: 'partId must name an existing part in the working document (unknown-part; sequential semantics as for linear-array). A locked source or locked ancestor group rejects with part-locked on partId. Copies-only: count (a safe integer in 1..256, invalid-count) is the number of NEW copies; the source is untouched and uncounted and there is no includeSource field. seed must be a safe integer in 0..4294967295 (invalid-seed) feeding a mulberry32 PRNG (integer ops only; never Math.random). bounds is a parent-local {min,max} box of strict finite vec3 records with min <= max per axis (invalid-bounds on bounds; equal ends are legal); exclusions, when present, is a list of at most 32 such boxes (invalid-bounds on exclusions/exclusions[i]). rotationDegrees, when present, is a strict {min,max} finite range with min <= max within -360..360 (invalid-rotation-range) defaulting to {0,360}; scaleRange, when present, is a strict finite range with 0 < min <= max (invalid-scale-range) defaulting to {1,1}. Sampling: each unit draw is nextUint32()/4294967295 in [0,1], mapped inclusively into its range and clamped; per attempt the stream draws position x,y,z first, an origin inside any exclusion (boundary inclusive) is discarded after exactly those draws and resampled, and an accepted attempt then draws the axis triple (2u-1 components, normalized; squared norm below 1e-12 redraws), the angle, then the scale scalar — always, even for omitted or degenerate ranges. Copy rotation is axisRotation(angle) * sourceRotation normalized (zero angle keeps the source rotation); copy scale is the scalar times the source scale; a non-finite computed position rejects on bounds, a non-finite rotation on rotationDegrees and a non-finite scale on scaleRange. Overlaps between copies are not checked. Attempts are bounded at 100 per copy and 4096 per command; exhaustion rejects with scatter-placement-failed on count before any copy is created. Generated ids `${idPrefix}-${k}` for k=1..count must be unused across parts and groups (duplicate-id on idPrefix) and at most 128 characters (invalid-id on idPrefix); the prefix itself is never created. Copies follow duplicate-part semantics (fresh ids, independent paint, no animation tracks), keep the source parent and pivot, and are named `${source name} ${k}`. Before any copy is created the command preflights the shared expansion budgets exactly as linear-array does; over-budget rejects with expansion-budget-exceeded on count and publishes nothing.',
  },
  {
    command: 'create-arc',
    rule: 'position is a required strict finite vec3 and rotation/scale/name/baseColor/parentGroupId follow add-part exactly (non-null parentGroupId must name an existing group in the working document). radius must be finite and > 0 (invalid-arc-radius); tubeRadius must be finite, > 0 and strictly less than radius (invalid-arc-tube-radius); spanDegrees must be finite, non-zero and within ±360 (invalid-arc-span); arcSegments must be a safe integer in 1..256 and tubeSegments a safe integer in 3..64 (invalid-segments); caps, when present, must be a boolean defaulting to true (invalid-arc-caps) and smoothShading a boolean defaulting to flat (invalid-smooth-shading). Geometry: XZ plane about +Y, angle 0 at +X increasing toward +Z, cross-sections in the radial/+Y plane with index 0 outermost; partial arcs have arcSegments+1 rings, complete ±360 arcs weld the seam (arcSegments rings, wrap quads, no caps). The part id is the optional caller-supplied partId when present (stable id, unique across parts and groups in the working document, duplicate-id on partId, and later commands in the batch may target the new part by it), otherwise generated exactly as add-part (`part-arc-r{baseRevision}-{index}`, collision-suffixed deterministically); vertex/face ids derive deterministically from it. Before creating anything the command preflights the shared expansion budgets: its face count (arcSegments*tubeSegments plus 2*tubeSegments cap triangles for a capped partial arc) against MAX_EXPANSION_FACES_PER_COMMAND and its parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on arcSegments and publishes nothing.',
  },
  {
    command: 'lathe-profile',
    rule: 'position is a required strict finite vec3 and rotation/scale/name/baseColor/parentGroupId follow add-part exactly (non-null parentGroupId must name an existing group in the working document). profile is a required flat list of 2..64 {radius, height} points (exact records of finite numbers): radius < 0 or non-finite rejects with invalid-lathe-radius on profile[i].radius, non-finite height with invalid-lathe-height on profile[i].height, other shape/count problems with invalid-lathe-profile on profile (or profile[i].height/profile[i].bogus for a malformed point); radius 0 is allowed only as the first/last point (invalid-lathe-pole on profile[i].radius); duplicate consecutive points or a both-poles band reject with degenerate-lathe-segment; a self-intersecting polyline (proper crossing, touching/collinear-overlapping non-adjacent segments, or adjacent backtracking) rejects with self-intersecting-lathe-profile on profile. segments must be a safe integer in 3..256 (invalid-segments); closed, when present, must be a boolean defaulting to false (invalid-lathe-closure) and smoothShading a boolean defaulting to flat (invalid-smooth-shading). Geometry: axis is local +Y through the part origin, heights along Y, ring vertex j at angle 2*pi*j/segments (0 = +X toward +Z) is (r*cos, height, r*sin); the seam is welded, pole ends collapse to one vertex with triangle-fan bands, and closed=true fan-caps open ends at radius > 0 to (0, height, 0) while pole ends ignore closure. Winding follows the profile direction (reversing the profile reverses facing; no normalization). The part id is the optional caller-supplied partId when present (stable id, unique across parts and groups in the working document, duplicate-id on partId, and later commands in the batch may target the new part by it), otherwise generated exactly as add-part (`part-lathe-r{baseRevision}-{index}`, collision-suffixed deterministically); vertex/face ids derive deterministically from it. Before creating anything the command preflights the shared expansion budgets: its face count (one `segments`-sized band per profile segment — quads or pole triangles — plus one `segments` cap fan per closed open end) against MAX_EXPANSION_FACES_PER_COMMAND and its parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on segments and publishes nothing.',
  },
  {
    command: 'create-shape',
    rule: 'position is a required strict finite vec3 and rotation/scale/name/baseColor/parentGroupId follow add-part exactly (non-null parentGroupId must name an existing group in the working document). shape is the strict discriminator: missing is missing-field, a non-string or any value other than "superellipsoid", "rounded-box", "corner-wedge", "capsule", "dome", "ogive", "frustum", "airfoil", "helix" or "annular-sector" is invalid-shape, and fields are validated against the selected variant only (a field belonging to another variant, including height on "corner-wedge" and width/depth on the axial variants, on "airfoil", on "helix" and on "annular-sector", is unknown-field at runtime). For "superellipsoid": width/height/depth are required finite numbers > 0 (invalid-dimensions); latitudeExponent/longitudeExponent are optional finite numbers in [0.25, 4] defaulting to 1 (invalid-exponent); segments is a required safe integer in 3..32 and rings a required safe integer in 2..64 (invalid-segments); smoothShading, when present, must be a boolean defaulting to flat (invalid-smooth-shading). Geometry: signed-power superellipsoid about +Y with half-dimensions, one shared vertex at each pole, rings-1 intermediate rings, triangle pole fans, quad bands and a modular wrapped seam (no duplicated seam vertices); both exponents at 1 yield a plain ellipsoid and faces wind outward. For "rounded-box": width/height/depth are required finite numbers > 0 (invalid-dimensions); cornerRadii is required, exactly four finite numbers >= 0 CCW from the bottom-left corner (BL, BR, TR, TL) — wrong length, non-finite or negative entries reject with invalid-corner-radius on cornerRadii (per-entry on cornerRadii[i]), as do adjacent radii overlapping their shared edge (sum beyond width for BL-BR/TR-TL or height for BR-TR/TL-BL; a sum exactly equal to the edge merges the shared tangent point once); cornerSteps is a required safe integer in 1..6 (invalid-segments); smoothShading tags side faces only, caps flat. Geometry: width x height XY outline with cornerSteps arc intervals per rounded corner (radius 0 emits one sharp corner, no duplicated tangent endpoints), extruded along Z by depth and centred on the origin, two contour rings with side quads and one ngon cap per end (loop at most 28 < 32), faces outward; all-zero radii give a plain box. For "corner-wedge": width/depth are required finite numbers > 0 (invalid-dimensions) and height is forbidden; cornerHeights is required, exactly four finite numbers > 0 above the base plane y=0 CCW in XZ from (-width/2, -depth/2) — malformed entries reject with invalid-corner-height on cornerHeights (per-entry on cornerHeights[i]); smoothShading tags every face. Geometry: planar trapezoid side quads and a bottom quad; the top is one quad when all heights are equal, otherwise two triangles split deterministically along the first-to-third diagonal (corners 0-2); faces wind outward. For the D04 axial variants ("capsule", "dome", "ogive", "frustum"): height is required finite > 0 centred on the origin (y in [-height/2, height/2]) and width/depth are forbidden; segments is a required safe integer in 3..32 (invalid-segments); capsule checks bottomRadius and topRadius independently (each required finite > 0, invalid-dimensions) and additionally requires height > bottomRadius + topRadius so the residual straight body is positive (invalid-dimensions on height); dome/ogive require radius finite > 0 (invalid-dimensions); frustum requires bottomRadius/topRadius finite > 0 (invalid-dimensions) and forbids steps; capsule/dome/ogive require steps a safe integer in 2..24 (invalid-segments). Geometry compiles to a bounded (radius, height) lathe profile through the shared lathe core (arithmetic counts via countLatheGeometry, surface via createLatheMesh, closed=true): capsule is two hemispherical ends (steps arc intervals each, tangency samples deduplicated) joined by a straight section between the tangency points with one pole at each end and no caps; dome is a half ellipse over steps intervals with one top pole (single vertex, never a zero-area closing ring) and a flat bottom cap; ogive uses r(t)=radius*(1-t^2) over steps intervals with one top pole and a flat bottom cap; frustum is the straight two-point profile with flat caps at both ends (distinct -Y/+Y normals); smoothShading tags band and pole-fan faces only, caps stay flat, and faces wind outward. For "airfoil": chord/thickness/span/tipScale are required finite numbers > 0 (invalid-dimensions; tipScale 0 rejects), camber is required finite and signed (0 symmetric, invalid-dimensions when non-finite), segments is a required safe integer in 4..15 (invalid-segments, the chord sampling interval count per surface), and width/depth/height are forbidden (unknown-field). Geometry: x=t*chord with centre 4*camber*t*(1-t) and half-thickness 0.5*thickness*sin(pi*t), one shared leading-edge and trailing-edge vertex giving a CCW loop of 2*segments points, lofted through the shared capped loft core along +Z with span centred (root z=-span/2, tip z=+span/2 scaled by tipScale about the chord midpoint (chord/2, 0)); topology is two rings, quad bands and one ngon cap per end; smoothShading tags bands only, caps stay flat, faces wind outward. For "helix": radius/tubeRadius are required finite numbers > 0 (invalid-dimensions), pitch is required, finite and nonzero with its sign alone setting handedness (invalid-dimensions on pitch), turns is required, finite and > 0 (fractional turns allowed; invalid-dimensions on turns), steps is a required safe integer in 3..63 with at least four intervals per turn (invalid-segments on steps), segments is a required safe integer in 3..32 (the circular section point count; invalid-segments), and width/depth/height are forbidden (unknown-field). Geometry: centreline [radius*cos a, pitch*a/(2*pi), radius*sin a] for a from 0 to 2*pi*turns sampled in steps intervals (steps+1 rings at independent heights, angular order always increasing), swept through the shared parallel-transport sweep core with a CCW circular section of tubeRadius; topology is an open tube whose warped band quads split along the first-to-third diagonal into triangle pairs, with one ngon cap per end (integer turns do not weld the endpoint rings); smoothShading tags bands only, caps stay flat, faces wind outward for either pitch sign. For "annular-sector": innerRadius/outerRadius/height are required finite > 0 with outerRadius > innerRadius (invalid-dimensions on outerRadius), spanDegrees is required, finite and in (0, 360] (invalid-dimensions), segments is a required safe integer in 1..256 with spanDegrees/segments < 180 (invalid-segments), width/depth are forbidden (unknown-field), and the optional contour is a 3..32 point simple closed {radial, axial} polygon normalized to innerRadius..outerRadius and -height/2..height/2 (each coordinate finite in 0..1; invalid-contour-radial / invalid-contour-axial per point, unknown keys invalid-contour, duplicate consecutive points or zero area degenerate-contour, zero radial extent degenerate-bore, self-intersection or collinear overlap self-intersecting-contour; clockwise input is reversed to canonical counter-clockwise order). Geometry: concentric stations about +Y (angle 0 at +X toward +Z) with height centred; without contour, four shared corners per station across top/bottom/inner/outer quads; with contour, one band per contour edge per angular interval (a planar edge stays a quad, an edge changing both radial and axial splits deterministically along its first-to-third diagonal into two triangles); partial spans close both radial ends with one flat contour ngon cap each, a 360-degree span welds by index with no caps; smoothShading tags band faces only, radial caps flat, faces outward (contour outward is the right of each counter-clockwise edge; inner wall toward the axis). Complete and partial tori use the existing create-arc command (360-degree span, seam welded, no caps), not a helix setting. The part id is the optional caller-supplied partId when present (stable id, unique across parts and groups in the working document, duplicate-id on partId, and later commands in the batch may target the new part by it), otherwise generated exactly as add-part (`part-shape-r{baseRevision}-{index}`, collision-suffixed deterministically); vertex/face ids derive deterministically from it through the generated-mesh builder. Before allocating anything the command preflights arithmetic counts (superellipsoid vertices 2+(rings-1)*segments and faces rings*segments; rounded-box from the contour loop count; wedge 8 vertices, 6-7 faces; axial variants from countLatheGeometry on the compiled profile; airfoil vertices 4*segments, faces 2*segments+2; helix vertices (steps+1)*segments and faces 2*steps*segments+2; annular-sector vertices P*stations and faces segments*sum(edge faces)+(full?0:2), where P is the contour point count (4 when omitted) and a contour edge contributes 1 face when it is planar (same radial or same axial) or 2 split triangles otherwise) against the shared expansion budgets: its faces against MAX_EXPANSION_FACES_PER_COMMAND and its parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on the variant resolution field (segments / cornerSteps / cornerHeights / steps / contour when an annular contour is present) and publishes nothing.',
  },
  {
    command: 'update-annular-recipe',
    rule: 'partId must name an existing part that owns a persisted annular recipe (unknown-recipe); locked parts reject with part-locked. At least one of innerRadius/outerRadius/height/spanDegrees/segments/contour is required (invalid-recipe-update), each numeric override must be finite and positive with spanDegrees in (0, 360] and segments 1..256, and the resulting outerRadius must exceed innerRadius with spanDegrees/segments < 180 (invalid-recipe-update). The stored recipe must be a supported kind/version with valid params (recipe-malformed). Before any rewrite the current part vertex/face ids must match the stored ownership and the resolved mesh signature must match the stored signature (recipe-stale); regeneration then rebuilds the same part id/transform/parent/pivot/extras/keys and preserves face appearance only for faces whose corner vertex ids survive, rejecting with recipe-conflict when a texture- or material-dependent face would be dropped. The contour is canonicalized counter-clockwise. One undo step.',
  },
  {
    command: 'update-longitudinal-loft',
    rule: 'partId must name an existing part that owns a persisted longitudinal-loft recipe (unknown-recipe); locked parts reject with part-locked. At least one of stations/segments/axis/interpolation/subdivisions/caps/smoothShading is required (invalid-recipe-update). stations uses the parametric station contract (strictly increasing at, positive dimensions, valid sections, bezier handles when interpolation is bezier); invalid station order or fields reject invalid-recipe-update. The stored recipe must be a supported kind/version with valid params (recipe-malformed). Before any rewrite the current part vertex/face ids must match stored ownership and the resolved mesh signature must match the stored signature (recipe-stale) — manual geometry edits reject with corrective guidance. Topology changes (station count, segments, caps presence or total intervals) reject with corrective guidance before building; after regeneration a mesh whose vertex/face ids or face corner structure differs rejects recipe-conflict. Compatible face appearance whose corner vertex ids survive is preserved, and a mapped/material face that would be dropped rejects recipe-conflict. The part id, parent, transform, pivot, extras and authored animation keys are preserved. One undo step; a no-op update publishes nothing.',
  },
  {
    command: 'bake-recipe',
    rule: 'Exactly one of partId or sourceGroupId is required (invalid-recipe when both or neither). partId must name an existing part that owns a persisted annular-sector or longitudinal-loft recipe; sourceGroupId an existing group that owns a persisted radial-assembly or paired-control-surfaces recipe (unknown-recipe). Locked owned nodes reject with part-locked. Baking detaches only the recipe record and ownership; the resolved mesh/layout/groups/parts, appearance, transforms, parents, pivots, extras and authored keys stay byte-identical. One undo step restores the recipe.',
  },
  {
    command: 'create-paired-control-surfaces',
    rule: 'hullPartId must name an existing part that owns a persisted longitudinal-loft recipe (unknown-recipe/recipe-stale); all owned static nodes and the hull reject part-locked when locked. station is a finite number in the inclusive 0..1 range; mirrorAxis, when present, is x, y or z and must not equal the hull loft axis (invalid-axis); offset is a finite vec3; mountingBasis, when present, is a finite non-zero quaternion; idPrefix is a stable id whose generated ids `${idPrefix}-root`, `${idPrefix}-port-mount`, `${idPrefix}-starboard-mount`, `${idPrefix}-port-surface`, `${idPrefix}-starboard-surface` must be unused across groups and parts and at most 128 characters (duplicate-id/invalid-id on idPrefix); parentGroupId follows creation parent rules, defaulting to the hull part parent; name/baseColor/scale follow add-part; points/uSegments/vSegments/wrapU/wrapV/interpolation/smoothShading follow create-surface (invalid-surface-points/invalid-segments/invalid-surface-wrap/invalid-surface-interpolation/invalid-smooth-shading). The hull section at the normalized station is evaluated through the hull\'s exact loft interpolation; cross-section offset components are fractions of the sampled station half-width/half-height and the loft-axis component is metres, mirrored across mirrorAxis for port; mountingBasis is reflected for port; mount poses compose the hull rest transform around its pivot and decompose into the root group space. Collapsed stations, singular/sheared hull transforms or nonpositive determinants reject recipe-rebuild-failed. Both control-surface parts are built through controlSurface.ts (port net mirrors the axis coordinate and reverses winding) and preflighted together against the shared expansion budgets (2 parts and 2x worst-case faces; expansion-budget-exceeded on uSegments). The recipe owns the root group, both mount group poses and both surface part ids; resolved groups and parts remain ordinary editable nodes. One undo step.',
  },
  {
    command: 'update-radial-assembly',
    rule: 'sourceGroupId must name an existing group that owns a persisted radial-assembly recipe at the supported version (unknown-recipe/recipe-malformed); locked owned nodes reject with part-locked. At least one of count/radius/phaseDegrees/sweepDegrees is required (invalid-recipe-update); count is a safe integer 1..256, radius a finite number > 0, phaseDegrees finite and sweepDegrees finite with |sweepDegrees| <= 360. The stored ownership must still cover the current source subtree and every slot subtree with unique owned ids (recipe-stale/recipe-conflict naming the affected ids); slot poses must match the recorded generated poses, except the source root when radius is supplied, or recipe-conflict lists the edited ids. Added slots duplicate the source subtree with fresh ids, paint and no keys and are preflighted against the shared expansion budgets (expansion-budget-exceeded on count). Removed slots must be pristine: authored keys, pose/geometry/appearance edits and instance links referencing their nodes reject with recipe-conflict naming the affected ids. Surviving slots keep their ids, paint/material overrides and keys and take the new bearing/radius; attached spokes refit between the pivot and the district ring anchor through the shared fit-between math, and a coincident or over-inset endpoint rejects with recipe-rebuild-failed. Planning is detached: any failure publishes nothing. One undo step; an override that changes nothing is a no-op.',
  },
  {
    command: 'create-surface',
    rule: 'position is a required strict finite vec3 and rotation/scale/name/baseColor/parentGroupId follow add-part exactly (non-null parentGroupId must name an existing group in the working document). points is a required rectangular control net points[u][v] of finite [x, y, z] triples: 2..32 rows and 2..32 columns, every row the same length — ragged nets, wrong axis counts, malformed triples and non-finite coordinates reject with invalid-surface-points (per entry on points[u][v][k]). uSegments and vSegments are required safe integers in 1..256 (invalid-segments); wrapU/wrapV, when present, must be booleans defaulting to false (invalid-surface-wrap), and a wrapped axis needs at least 3 controls and 3 samples on that axis (invalid-surface-wrap on wrapU/wrapV); interpolation, when present, must be "linear" or "catmull-rom" defaulting to "linear" (invalid-surface-interpolation); smoothShading a boolean defaulting to flat (invalid-smooth-shading). Geometry: rows then columns sampled with the D02 profile helpers (linear = piecewise bilinear, catmull-rom = tensor-product cubic Hermite with centered-secant tangents, periodic on wrapped axes); open axes keep both endpoints, wrapped axes omit the repeated endpoint and join by index modulo the sample counts (one seam, no duplicated seam ring); cells wind in increasing U then V, planar cells stay quads and nonplanar cells split along the first-to-third diagonal. Collapsed cells (zero-length edge or near-zero area) reject with collapsed-surface-cell on points and reversed bow-tie cells with reversed-surface-cell on points. The part id is the optional caller-supplied partId when present (stable id, unique across parts and groups in the working document, duplicate-id on partId, later commands may target it), otherwise generated exactly as add-part (`part-surface-r{baseRevision}-{index}`, collision-suffixed deterministically); vertex/face ids derive deterministically from it through the generated-mesh builder. Before allocating anything the command preflights worst-case arithmetic counts (samples (wrapU ? uSegments : uSegments+1) * (wrapV ? vSegments : vSegments+1); cells uSegments*vSegments; faces 2*cells; corners 6*cells) against the shared expansion budgets: its worst-case faces against MAX_EXPANSION_FACES_PER_COMMAND and its parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on uSegments and publishes nothing.',
  },
  {
    command: 'sweep-profile',
    rule: 'position is a required strict finite vec3 and rotation/scale/name/baseColor/parentGroupId follow add-part exactly (non-null parentGroupId must name an existing group in the working document). path is a required flat list of 2..64 {x, y, z} points (3..64 when closed) and section a required flat list of 3..32 {x, y} points (exact records of finite numbers): malformed points and non-finite coordinates reject with invalid-sweep-path on path[i].<axis> / invalid-sweep-section on section[i].<axis> (or on path/section for shape/count problems); duplicate consecutive path points (zero-length segments, including a closed path repeating its first point at the end) reject with degenerate-sweep-path; a direction change of 175 degrees or more at any path point rejects with reversed-sweep-path; duplicate consecutive section points (including last == first) or a zero signed-area section reject with degenerate-sweep-section; a self-intersecting section polygon rejects with self-intersecting-sweep-section. closed, when present, must be a boolean defaulting to false (invalid-sweep-closure); caps, when present, a boolean defaulting to true (invalid-sweep-caps), ignored when closed; smoothShading a boolean defaulting to flat (invalid-smooth-shading). sectionAxis, when present, is an exact finite nonzero {x, y, z} direction (invalid-section-axis on sectionAxis.<axis> for a non-finite component, on sectionAxis for shape/zero/parallel problems): it replaces only the initial normal — the unit hint projected perpendicular to the first tangent and normalized — keeping binormal = normal x tangent, the same transport and the same caps/winding; a hint parallel to the initial tangent (perpendicular residual at or below 1e-6) rejects, and omitting it keeps the least-aligned-world-axis frame byte-identical. Spline sampling (S04): pathInterpolation, when present, must be "catmull-rom" (invalid-sweep-path-interpolation) and steps, when present, a safe integer in 1..63 (invalid-sweep-path-steps); the two fields are required together (the absent field rejects) and neither may combine with closed:true in v1 (invalid-sweep-path-interpolation on pathInterpolation, or invalid-sweep-path-steps on steps when only steps is present). With both present the authored path points are open Catmull-Rom control points resampled by arc length into steps+1 rings (authored endpoints exact; resampled points re-validated for zero-length segments, zero tangents and reversals) and fed to the same transport/counts/caps; without both fields the legacy polyline (including closed sweeps) is unchanged. Geometry: deterministic parallel-transport frames (ring tangent = end segment direction or interior bisector; initial normal from the least-aligned world axis X/Y/Z projected perpendicular to the first tangent; binormal = normal x tangent; shortest-arc transport between successive tangents, re-orthonormalized; closed loops distribute the transport mismatch twist linearly as (i/n) of the mismatch about each tangent so the welded wrap band connects continuously); one ring per (resampled) path point shared between adjacent bands; CCW sections (positive signed area) face outward with positive capped volume, CW flips facing; open capped ends are single coplanar ngon faces. The part id is the optional caller-supplied partId when present (stable id, unique across parts and groups in the working document, duplicate-id on partId, and later commands in the batch may target the new part by it), otherwise generated exactly as add-part (`part-sweep-r{baseRevision}-{index}`, collision-suffixed deterministically); vertex/face ids derive deterministically from it. Before creating anything the command preflights the shared expansion budgets: its face count (one quad per path segment (per path point when closed) times section edges, plus 2 cap ngons for an open capped sweep) against MAX_EXPANSION_FACES_PER_COMMAND and its parts/faces/work summed with earlier batch commands against MAX_GENERATED_PARTS_PER_BATCH, MAX_GENERATED_FACES_PER_BATCH and MAX_EXPANSION_WORK_PER_BATCH; over-budget rejects with expansion-budget-exceeded on path and publishes nothing.',
  },
  {
    command: 'recolor-faces',
    rule: 'selector is an exact record: explicit faceIds (nonempty, duplicate-free, at most MAX_FACE_SELECTOR_IDS stored ids; invalid-face-selector, invalid-id per entry) XOR scope/filter fields — groupId and partId are mutually exclusive (invalid-face-selector on selector.partId), includeDescendants requires a groupId and a boolean value (invalid-face-selector), faceIndexRange is an exact {start, end?} record of safe-integer indices with start <= end (invalid-face-selector; missing start is missing-field), orientation is an exact {axis: x|y|z, sign: positive|negative} record (invalid-face-selector; missing axis/sign is missing-field); unknown fields at any selector level reject with unknown-field. Resolution against the working document, in stable order (explicit list order verbatim; scopes in document part/mesh order): unknown explicit face ids reject with unknown-face on selector.faceIds[i], unknown group/part scopes with unknown-group/unknown-part (a part id as groupId is unknown-group and vice versa), ranges clamp to existing faces, and orientation matches the dominant axis (largest absolute component, ties keep the earliest x/y/z axis) of the LOCAL Newell face normal with the requested sign — degenerate faces with no normal never match an orientation criterion. More than MAX_RECOLORED_FACES_PER_COMMAND matched faces rejects with face-selector-too-large on selector before anything is painted. Per-face semantics are exactly fill-face (mapped: fill the UV polygon clipped to its slot, baseColor untouched, never allocate) and set-part (solid: set baseColor, stay unmapped); any matched face on a locked part rejects with part-locked on selector. An empty match is a successful no-op; already-colored faces record no affected ids.',
  },
  {
    command: 'remap-solid-palette',
    rule: 'Use disjoint one-part selectors and distinct opaque source colors. Inspect up to 4096 faces per command. Protected appearances are skipped, and replacements never cascade.',
  },
  {
    command: 'paint-gradient',
    rule: 'selector behaves exactly as recolor-faces (invalid-face-selector/missing-field/invalid-id shapes; unknown-face/unknown-group/unknown-part at resolution; face-selector-too-large above MAX_RECOLORED_FACES_PER_COMMAND matched faces; part-locked on selector). direction is a strict finite vec3 (invalid-transform on direction/direction.<axis>); a zero direction, or one whose Math.hypot norm is not finite or not > 0, rejects with invalid-gradient-direction on direction. stops is a list of 2..32 exact {offset, color} records: shape/count problems reject with invalid-gradient-stop on stops (or stops[i] for a malformed entry); missing offset/color is missing-field on stops[i].<field>; unknown entry fields reject with unknown-field; a non-finite offset, an offset outside [0,1], or an offset not strictly greater than its predecessor rejects with invalid-gradient-stop on stops[i].offset; a bad colour rejects with invalid-color on stops[i].color. Parameter space: per matched face, centroid = arithmetic mean of its corner vertex positions in PART-LOCAL mesh space (a face with no corners or a missing vertex rejects with unknown-vertex on selector before anything is painted); proj = centroid dot normalized(direction); per part, u = (proj-min)/(max-min) over that part\'s matched faces (max==min, including a single face, gives u=0.5 for all of that part\'s faces; normalization is per part, so parts seam at their boundaries). Colour: t<u clamped to [first.offset,last.offset] takes the end stop colour; between stops each straight RGBA channel interpolates linearly and is Math.round-ed; u exactly at a stop offset returns that stop colour exactly. Reversing direction maps u to 1-u exactly. Application is exact recolor-faces per-face semantics via the shared bulk paint core (solid: baseColor, no allocation; mapped: flat fill of the slot-clipped UV polygon via the fill-face core, baseColor untouched); locks and mapped-face validity for every match preflight before any paint, and any failure discards the whole batch (no partial paint). Empty matches and already-that-colour faces are no-ops recording no affected ids; affected ids record changed faces in match order plus mutated texture ids.',
  },
  {
    command: 'paint-stripes',
    rule: 'selector and direction behave exactly as paint-gradient (invalid-face-selector/missing-field/invalid-id shapes; unknown-face/unknown-group/unknown-part/unknown-vertex resolution failures; face-selector-too-large; part-locked on selector; invalid-gradient-direction on a zero/non-finite-norm direction). colors is a list of 2..32 RGBA colours: shape/count problems reject with invalid-stripe-palette on colors; a bad entry rejects with invalid-color on colors[i]. period is required, finite and in (0,1] (invalid-stripe-period on period for 0, negative, over-1, non-finite or non-number values; missing is missing-field). phase, when present, must be finite and in [0,1) defaulting to 0 (invalid-stripe-phase on phase). stripeIndex = floor((u+phase)/period) mod colors.length, where u is the paint-gradient per-part part-local parameter; a u+phase landing exactly on a multiple of period takes the higher stripe (floor semantics); period 1 with phase 0 is the degenerate single band spanning the whole closed u range, so every face including u=1 selects colors[0] (the one documented exception to the floor advance at the range endpoint). Application, preflight/no-partial-paint, no-op (empty/already-that-colour) and affected-id rules are exactly paint-gradient/recolor-faces via the shared bulk paint core; one undo step.',
  },
  {
    command: 'create-material',
    rule: 'materialId must be a fresh stable id (invalid-id) unused among materials (duplicate-material on materialId); name is a nonblank display name of at most 120 code points (invalid-name) and color a strict RGBA tuple (invalid-color).',
  },
  {
    command: 'update-material',
    rule: 'materialId must name an existing material in the working document (unknown-material on materialId); at least one of name/color is required (invalid-material-update on type). An update identical to the stored name+color is a no-op recording no affected ids.',
  },
  {
    command: 'delete-material',
    rule: 'materialId must name an existing material (unknown-material) with no face referencing it; any referencing face rejects with material-in-use on materialId — detach first.',
  },
  {
    command: 'assign-material',
    rule: 'materialId must name an existing material in the working document (unknown-material on materialId, checked before any face is touched). The selector behaves exactly as recolor-faces (invalid-face-selector/missing-field/invalid-id shapes; unknown-face/unknown-group/unknown-part at resolution; face-selector-too-large above MAX_RECOLORED_FACES_PER_COMMAND matched faces; part-locked on selector for any matched face on a locked part). Every matched face (solid or mapped) gets materialId set; faces already carrying it are unchanged and record no affected ids. An empty match is a successful no-op. Appearance precedence: mapped texture highest, then assigned material colour on solid faces, then baseColor; a dangling assignment resolves as unassigned. Painting a solid assigned face (recolor-faces/paint-gradient/paint-stripes) clears its assignment; painting a mapped assigned face keeps it.',
  },
  {
    command: 'detach-material',
    rule: 'The selector behaves exactly as assign-material (resolution failures, cap, part-locked on selector). Matched faces with an assignment get materialId cleared to null; faces without one are unchanged and record no affected ids. An empty match is a successful no-op.',
  },
  {
    command: 'simplify-parts',
    rule: 'groupId/partId scopes are mutually exclusive and includeDescendants requires a groupId (invalid-simplify-scope); unknown scopes reject with unknown-group/unknown-part on groupId/partId; more than 512 scoped parts reject with simplify-scope-too-large. previewRevision is required and must be a nonnegative safe integer (missing-field / invalid-preview-revision at shape validation); at planning it must equal the batch baseRevision/current revision — an older previewRevision rejects with stale-preview and one ahead of baseRevision with invalid-preview-revision, both on previewRevision. The command re-derives the simplify-preview classification against the working document deterministically; if any scoped part is skipped (hidden, locked, nonuniform-material, unsupported) the whole batch rejects with simplify-part-skipped naming the first skipped part and reason. Unchanged parts are untouched; all-unchanged and empty scopes are no-ops. Merges follow the editor simplifyModel rules (clean two-face coplanar seams only; equal solid colours, shared affine UV maps, or uniform legacy slot paint; nonmanifold seams, split shells without clean seams, holes and differing paint stay separate at component level). A uniform materialId across every face a merge consumes is restored onto the surviving face (the join helpers drop it); conflicting materialIds skip the part. Simplification never deletes a part.',
  },
  {
    command: 'pack-parts',
    rule: 'groupId/partId scopes are mutually exclusive and includeDescendants requires a groupId (invalid-pack-scope); unknown scopes reject with unknown-group/unknown-part on groupId/partId; more than 512 scoped parts reject with pack-scope-too-large. solidIslandSize, when present, must be an integer 2-256 (invalid-solid-island-size) and gutter an integer 0-8 (invalid-gutter); omitted values use 32 and 1. previewRevision is required and must be a nonnegative safe integer (missing-field / invalid-preview-revision at shape validation); at planning it must equal the batch baseRevision/current revision — an older previewRevision rejects with stale-preview and one ahead of baseRevision with invalid-preview-revision, both on previewRevision. The command re-derives the pack-preview classification: any scoped part that is hidden, locked, belongs to a live linked instance (source or materialized copy), or references a texture with a locked paint layout rejects the whole batch untouched with pack-part-skipped naming the first part and reason, before any plan or allocation. The shared sheet planner then rejects an unsupported UV loop (pack-unsupported-uv naming part/face), an empty face scope (pack-no-scope) or a layout above the sheet limits (pack-overflow reporting required dimensions, limits and retry options) with no pixel buffer allocated. Geometry is never merged: part/vertex/face ids, triangle order, transforms and named-material/emissive carriers survive; only face textureId/slot/UVs change. Textures referenced by faces outside the scope keep their exact bytes and owner (or hand ownership to a surviving referencing part); repacked-only records are removed. One undo step.',
  },
  {
    command: 'set-primitive-segments',
    rule: 'groupId/partId scopes are mutually exclusive and includeDescendants requires a groupId (invalid-primitive-segments-scope); unknown scopes reject with unknown-group/unknown-part on groupId/partId; more than 512 scoped parts reject with primitive-segments-scope-too-large. segments is required and must be 8, 16 or 32 (missing-field / invalid-segments at shape validation) — the builder-supported set shared by cylinder, tube and sphere, so no per-kind range check reaches planning. previewRevision rules mirror simplify-parts (missing-field / invalid-preview-revision at shape validation; stale-preview / invalid-preview-revision at planning). Recognition is by rebuild-compare (parts store no primitive descriptor): a round candidate is identified by vertex/face counts, then the mesh must deep-equal builder output (vertex positions in order, face loops as index sequences, smooth/two-sided flags) for some segments and smoothShading; a count-matched round candidate that fails content comparison skips as edited-mesh, a mesh matching no round candidate skips as unsupported-kind. Paint guards precede recognition: any mapped face skips as mapped-paint, more than one distinct materialId as nonuniform-material, more than one distinct base colour as painted-mesh; hidden/locked host state precedes all. A uniform materialId is reapplied to every rebuilt face; a uniform base colour (a builder parameter) is passed to the builder. STRICT: any skipped scoped part rejects the whole batch with primitive-segments-part-skipped naming the first skipped part and reason. Parts already at the target count are untouched; all-unchanged and empty scopes are no-ops. The replacement mesh is fresh builder output with idPrefix = part id.',
  },
  {
    command: 'move-vertices',
    rule: 'partId must name an existing part in the working document (unknown-part; a group id reports it is a group, not a part); a locked part rejects with part-locked on partId. vertexIds must hold 1-256 distinct stored ids (invalid-vertex-ids at shape validation), every one on that part: an id found nowhere rejects with unknown-vertex, and an id belonging to another part rejects with the distinct unknown-vertex message naming the owning mismatch, both on the offending vertexIds[i]. delta must be an exact {x,y,z} record of finite components (invalid-delta). The move runs through the editor translateVertices kernel on the candidate, so shared vertices move once and loops, UVs, shading and paint are preserved; the delta is part-local, so parent transforms never affect the local result. A zero delta is a no-op after all target checks. A changed move reports the part, the moved vertex ids in command order and the incident faces in mesh order.',
  },
  {
    command: 'pull-face',
    rule: 'partId must name an existing part in the working document (unknown-part; a group id reports it is a group, not a part); a locked part rejects with part-locked on partId. faceId must name a face on that part in the working document (unknown-face; a face owned by another part gets a distinct message, and a face removed by an earlier command rejects as unknown). distance must be finite and nonzero (invalid-distance at shape validation) and positive at planning (invalid-distance); the kernel also requires at least three corners and a nondegenerate normal, rejecting otherwise with unsupported-geometry on faceId. The pull runs through the editor pullFaceWithUvs kernel on the candidate (explicit pull only, no auto-join): the cap keeps its id, colour, texture, slot and UVs while each new side quad receives an allocated paint region; if side allocation fails the whole batch rejects with paint-allocation-failed on faceId and publishes nothing. A changed pull reports the part, cap and side face ids, new cap vertex ids and touched texture ids.',
  },
  {
    command: 'inset-face',
    rule: 'partId must name an existing part in the working document (unknown-part; a group id reports it is a group, not a part); a locked part rejects with part-locked on partId. faceId must name a face on that part in the working document (unknown-face; a face owned by another part gets a distinct message, and a face removed by an earlier command rejects as unknown). The inset runs through the editor insetFaceWithPaint kernel on the candidate at the fixed INSET_FACE_SCALE: the centre keeps the requested face id (shared-atlas mapped faces keep texture, slot and paint with cropped UVs; unmapped faces are remapped by allocation) and each border quad receives its own allocated slot sampled from the original mapping. Faces that are non-convex, nonplanar, degenerate or under three corners, and paint mappings the helper cannot preserve (legacy per-part pages, imported textures, missing texture, UVs leaving the atlas slot), reject with unsupported-geometry on faceId. A full atlas or any side/centre allocation failure rejects with paint-allocation-failed on faceId and publishes nothing. A changed inset reports the part, centre-then-border face ids in loop order, centre vertex ids and touched texture ids.',
  },
  {
    command: 'align-parts',
    rule: 'partIds must hold 2-64 distinct stored ids (invalid-part-ids at shape validation); every entry must name an existing part in the working document (unknown-part on partIds[i], with a distinct group-id message). anchorId must be one of partIds (invalid-part-ids on anchorId at planning). axis must be x, y or z (invalid-axis). Locked parts reject with part-locked and hidden parts with part-hidden on partIds[i] — the anchor included, mirroring the editor align action — while keyed parts align at rest with clips preserved like transform-part. A non-anchor part whose parent world matrix is singular (determinant zero or non-finite) rejects with singular-parent on partIds[i]. The alignment runs through alignPartsToAnchor on the candidate with the anchor ordered last: only the chosen world-bounds centre coordinate moves, other coordinates, rotations, scales, pivots and the anchor record are preserved, and vertex-less parts are skipped. Already-aligned sets are no-ops; a changed alignment reports only moved part ids, never the anchor.',
  },
  {
    command: 'set-dimensions',
    rule: 'partId must name an existing part in the working document (unknown-part; a group id reports it is a group, not a part); a locked part rejects with part-locked on partId. dimensions must be an exact record with at least one of x/y/z and no other keys (unknown-field); each present length must be finite and greater than zero (invalid-dimensions). Length on an axis is defined as the part local mesh extent on that axis times the absolute local scale on that axis, before ancestor transforms. A requested axis whose local extent is zero (including a vertex-less mesh) rejects with zero-extent on dimensions.<axis>. The required factor target/currentLength must be finite and within the resize-part bounds 0.001-1000, and the resulting signed scale finite and nonzero, otherwise invalid-factor on dimensions.<axis>. Only the local scale changes (sign, pivot, position, rotation and mesh preserved); unspecified axes are untouched. An already-exact set is a no-op. A changed set reports only the part.',
  },
  {
    command: 'loft-profile',
    rule: 'stations must hold 2-32 exact {z, points} records (invalid-loft-stations) with finite z strictly increasing (degenerate-loft-stations on stations[i].z); every station points list must be a simple polygon of 3-32 finite {x, y} points passing the sweep section rules (invalid-loft-section / degenerate-loft-section / self-intersecting-loft-section on the offending point or edge), every station must carry the same point count (mismatched-loft-points on stations[i].points; no resampling), and every station must be counter-clockwise with positive signed area (clockwise-loft-section). caps, when present, must be a boolean (invalid-loft-caps); optional partId is a caller-supplied stable id unique across parts and groups in the working document (duplicate-id on partId; later commands in the batch may target the new part by it; omitted keeps the generated `part-loft-r{baseRevision}-{index}`). Cross-station self-intersection is NOT detected: twisted correspondences can self-intersect bands undetected. Bands are quad records split along the (i,j)-(i+1,j+1) diagonal at export; caps=true adds one coplanar ngon per end (start reversed -Z, end +Z). Outline mode (S03, profileMode "outline"): stations are {at, shape: "custom", points} (simple CCW 3-32 points, perimeter-resampled to segments from authored point 0; clockwise/non-simple reject invalid-loft-section family / clockwise-loft-section) or {at, shape: "rounded-rectangle", width, height, cornerRadii[4], offsetX?, offsetY?, rotationDegrees?} (D05 radii CCW from bottom-left, overlaps invalid-corner-radius, zero radius sharp; segments must be divisible by 4 for equal per-corner samples); capStart/capEnd take "flat"|"open"|{type:"point",depth}|{type:"round",depth,steps 2-8} (malformed invalid-loft-cap; depths positive outward along the end axis; round caps end in one shared pole); caps in outline mode and capStart/capEnd outside it reject invalid-loft-cap; worst-case counts including cap rings preflight expansion budgets on stations.',
  },
  {
    command: 'add-mesh',
    rule: 'position is a required strict finite vec3 and rotation/scale/name/baseColor/parentGroupId follow add-part exactly (non-null parentGroupId must name an existing group in the working document: unknown-group, or invalid-parent for a part id). vertices is a required list of [x, y, z] triples and faces a required list of exact {indices, baseColor?, smoothShading?} records (unknown/missing fields and malformed shapes reject invalid-mesh at shape validation): every vertex component must be finite (invalid-mesh on vertices[i][k]) and within the planner coordinate bound, every indices list must hold 3-32 zero-based safe integers in winding order (invalid-mesh outside that range), and face baseColor/smoothShading follow the usual colour/boolean rules. Before any geometry work the planner counts raw vertices/faces/corners and preflights the per-mesh caps (8192 vertices, 4096 faces, 16384 corners) plus the shared expansion budgets summed with earlier batch commands; over-budget rejects with expansion-budget-exceeded (on vertices/faces) and publishes nothing. The shared generated-mesh builder then rejects structural problems with invalid-mesh and topology/geometry problems (unreferenced vertices, repeated corners, zero-length/degenerate/nonplanar/folded/self-intersecting loops, duplicate loops even rotated or reversed, triangulation coverage failures, an edge with over two incident faces, a shared edge walked twice in one direction, disconnected vertex fans) with invalid-topology, paths rooted at commands[i]. Each accepted loop is stored as one native face with corners preserved in order and must triangulate to n-2 non-degenerate triangles covering every corner and directed boundary edge. Boundary edges and disconnected components with disjoint indices are allowed; no welding or orientation reversal. The part id is the optional caller-supplied partId when present (stable id, unique across parts and groups in the working document, duplicate-id on partId, checked before any element id is created, and later commands in the batch may target the new part by it), otherwise generated exactly as add-part with the mesh prefix (`part-mesh-r{baseRevision}-{index}`, collision-suffixed deterministically); vertex/face ids derive from it as `-vN`/`-fN` in input order, suffix-shifted as a whole prefix on any document-wide collision. Affected reports the new part (and its parent group when parented); expansion is charged exactly once through the shared ledger.',
  },
  {
    command: 'create-paint-sheet',
    rule: 'textureId must be a stable id not already present in document.textures (duplicate-id on textureId at planning); name must be nonblank at most 120 code points (invalid-name); width/height must be integers 1-4096 with width*height <= 8388608 (invalid-sheet-size at shape validation, rechecked at planning); background must be a solid RGBA colour (invalid-color). partId must name an existing part (unknown-part; a group id reports it is a group, not a part); a locked part rejects with part-locked on partId. faceId must name a face on that part (unknown-face, distinct foreign message) that is still solid (already-mapped on faceId otherwise). The face loop is projected with the atlas planar basis and fitted aspect-preserving and centred into the sheet at pixel centres (upper-left origin); a zero-area projection rejects with zero-projection-area on faceId before anything is allocated. The sheet record mirrors imported-image semantics (kind imported, source {name, uri:null, mimeType image/png, width, height, wrap clamp}, ownerPartId = partId) filled with background; the face takes textureId with slot 0 and fitted UVs, baseColor unchanged, and no existing slot page is touched.',
  },
  {
    command: 'create-material',
    rule: 'materialId must be unused across materials (duplicate-material). Optional appearance fields (unlit/emissive/emissiveStrength/mapTint/alphaMode/alphaCutoff) validate as triples in [0,1], alphaMode enum and finite nonnegative cutoff; null/black/identity store absent. Resulting unlit+emissive, unlit+nonzero emissiveStrength, or cutoff without MASK rejects with invalid-material-appearance.',
  },
  {
    command: 'update-material',
    rule: 'materialId must exist (unknown-material). At least one patchable field required; omitted fields preserved, explicit null resets that field (alphaCutoff reset falls back to the MASK default 0.5 at resolution). Resulting unlit+emissive, unlit+nonzero emissiveStrength, or cutoff without MASK rejects with invalid-material-appearance; any referencing face on a locked part rejects with part-locked. An identical patch is a no-op.',
  },
  {
    command: 'set-metadata',
    rule: 'nodeId must name an existing part or group (unknown-node); extras must be null (clear) or a bounded record (depth at most 8, at most 16 KiB serialized, unsafe keys rejected at any depth, finite JSON values only, top-level "_" keys reserved) otherwise invalid-metadata. Locked parts, locked groups and groups with locked descendants reject with part-locked. An identical record is a no-op.',
  },
  {
    command: 'set-asset-profile',
    rule: 'rootGroupId must name an existing top-level group (unknown-group; a part id or nested group rejects with invalid-root-group); assetId must be unique document-wide across profiles (duplicate-id); forward/right must be distinct orthogonal signed horizontal axes (invalid-asset-profile); locked self, descendant groups and descendant parts reject with part-locked. An identical profile is a no-op.',
  },
  {
    command: 'create-socket',
    rule: 'groupId must be unused across parts and groups (duplicate-id); parentGroupId must name an existing group (unknown-group; a part id rejects with invalid-parent); the socket name must be unique among sockets in the same top-level root subtree (duplicate-socket-name); spanM, when present, must be finite and > 0 (invalid-span); locked parents (self, ancestors, locked descendants) reject with part-locked. The created group is empty with unit scale and zero pivot.',
  },
  {
    command: 'snap-sockets',
    rule: 'movingRootId must name an existing part or group (unknown-moving-root); both socket ids must name groups carrying valid extras.socket (unknown-socket); movingSocketId must sit inside movingRootId (moving-socket-outside-root); targetSocketId must not sit inside the moving subtree (target-in-moving-subtree); roles must mate under the mount/hitch pair or same-role placement/ground-contact (role-mismatch); keyed moving-root ancestors or socket ancestors reject animated-target; mirrored, sheared or singular socket/parent frames reject transform-not-representable at the authored scale; locked moving assemblies and locked descendants reject with part-locked. fitRevision must equal baseRevision (older rejects stale-preview; ahead rejects invalid-preview-revision). The moving root keeps its authored scale, pivot and descendants; one undo step.',
  },
  {
    command: 'project-uv',
    rule: 'partId must name an existing part (unknown-part; a group id reports it is a group, not a part); a locked part rejects with part-locked on partId. textureId must name an existing texture (missing-texture) that is not a shared atlas page (atlas-texture-target); rect is an exact integer {x,y,width,height} record with x,y >= 0 and width,height >= 1 (invalid-paint-region) lying fully inside the texture (invalid-paint-region on rect at planning). faceIds must hold 1-256 distinct ids (invalid-face-ids at shape validation), each naming a face on that part in the working document (unknown-face; a face owned by another part gets a distinct message) that is solid or already arbitrarily mapped onto the target sheet (mismatched-sheet otherwise, including atlas-slot faces). plane must be XY, XZ or ZY (invalid-plane); flips must be booleans (invalid-flip). A face whose projected extent on a plane axis is zero rejects with collapsed-face on faceIds[i]; a zero shared extent rejects with zero-extent. Mapping: one shared projected AABB; norm per axis (flipU mirrors normU); px = rect.x + normU*(rect.width-1) + 0.5; py = rect.y + (flipV ? normV : 1-normV)*(rect.height-1) + 0.5 (positive second axis up by default); uv = (px/texW, py/texH). Pixels are never touched; the texture id is reported only when a solid face newly references it. A linked texture\'s UV signature changes on commit, ending its live link through the coordinator\'s existing observe/invalidate protocol; a rejected batch leaves the signature (and link) untouched.',
  },
  {
    command: 'transform-uv',
    rule: 'partId must name an existing part (unknown-part; a group id reports it is a group, not a part); a locked part rejects with part-locked on partId. faceIds must hold 1-256 distinct ids (invalid-face-ids at shape validation), each naming a face on that part (unknown-face; a face owned by another part gets a distinct message). Every face must already be arbitrarily mapped onto ONE same sheet: solid faces, atlas-slot faces, other-texture faces and mixed-sheet selections reject with mismatched-sheet on the offending faceIds[i], and a face whose texture record is missing rejects with missing-texture. pivotPx is an exact finite {x,y} record and scale an exact {x,y} record with each factor finite and in (0,1000], quarterTurns a safe integer normalized mod 4, offsetPx an exact {x,y} record of safe integers (invalid-transform on the offending sub-field at shape validation). Formula per corner: p=(u*texW-0.5, v*texH-0.5); scale about pivot; rotate clockwise in screen coords ((dx,dy)->(-dy,dx) per turn); add offsetPx; uv=((px+0.5)/texW, (py+0.5)/texH). Any resulting UV outside [0,1] rejects with uv-out-of-bounds on faceIds[first offender] naming every offending face id in the message (pre-existing out-of-bounds UVs on selected faces therefore also reject unless the transform brings them back inside; unselected faces are never touched). Overlapping results are allowed. Only selected faces\' UV loops change; pixels, geometry and the texture record are untouched, and the texture id is never reported affected.',
  },
  {
    command: 'set-sheet-layout',
    rule: 'textureId must name an existing texture (missing-texture). regions must hold at most 64 unique nonblank names (invalid-sheet-layout) of exact {name,x,y,width,height} records with integer x,y >= 0 and width,height >= 1 (invalid-paint-region) lying fully inside the texture (invalid-paint-region on regions[i] at planning); overlaps are allowed. locked must be boolean; locked:true with empty regions rejects (invalid-sheet-layout). When the current layout is locked, only a pure unlock (identical regions, locked:false) is accepted — region changes, re-locking with different regions, or bundling an unlock with other edits to the same texture reject with layout-locked. regions:[] with locked:false clears the layout field. The shared before/after guard (findLayoutViolations) runs on every planned batch: any geometry/UV/dimension/topology change to a texture whose layout was locked in the original document rejects the whole batch with layout-locked, exempting only planner-authorized pure unlocks recorded in the batch (digest must still match). Pixel-only edits never trip the guard (the digest excludes pixels and the lock flag). Identical layout re-application is a no-op.',
  },
  {
    command: 'save-camera',
    rule: 'cameraId is a caller-supplied stable id stored on the document cameras list: a duplicate id without replace:true rejects duplicate-id; remove:true or replace:true naming an unknown id rejects unknown-camera at commands[i].cameraId. Removing a camera referenced by any clip cameraTracks or cameraCuts rejects camera-in-use and lists affectedClipIds; replacing a camera with a projection that makes existing clip camera keys incompatible rejects camera-projection-incompatible and lists affectedClipIds; same-projection replacement is allowed. Pose/lens shape validity is enforced by the DSL validator before planning; both reference rejections are atomic and non-destructive.',
  },
  {
    command: 'set-presentation',
    rule: 'Fields patch the document presentation record in one undoable step: omitted preserves, explicit null clears that field to its legacy default, and clearing every field removes the presentation record. Malformed values reject invalid-presentation naming the field; explicit per-render options still win over saved values at render resolution. pointLights (M09) replaces the whole bounded set (at most 8 records, unique ids; invalid entries reject invalid-point-lights naming the entry field) and is reconciled by id in the shared rig, disposing removed lights. grain (M02) is a complete {cellPx 1-6, strength 0-1, bands integer 2-16} record replacing the whole profile; null clears it without forcing ditheredLighting. directionSpace (M02) is world|camera|null: camera requires a directional record in the candidate (existing or supplied in the same patch; clearing directional in the same patch while asking camera rejects invalid-presentation at directionSpace), world/null canonicalize to absent, clearing directional without a space clears the space, and a new directional without a space inherits the current space. orderedFog (R06 wiring, formatVersion 39) is a complete record replacing the whole profile (all fields optional; farDistance must be >= clearDistance when both are present; malformed values reject invalid-presentation at the exact orderedFog sub-path, mirroring document validation); null clears it to the legacy shading path. localFogVolumes (R07 wiring, formatVersion 40) is a complete config replacing the whole set (1-4 volumes with unique ids and kind/geometry coupling: box center+halfExtents, sphere center+radius, standalone cone apex-or-center+direction+range, lamp-bound cone may omit apex/direction/range; malformed values reject invalid-presentation at the exact localFogVolumes sub-path); null clears to no local fog.',
  },
  {
    command: 'draw-face-shapes',
    rule: 'The target face must resolve to a mapped, unlocked face (same resolution failures as draw-face-shape). Every shape preflights before any texel is written: image-space endpoints must lie inside the texture (invalid-pixel-coordinate at the commands[i].shapes[j] path) and the summed candidate texel visits over 1048576 reject paint-cost-exceeded at commands[i].shapes. Painting clips to the face coverage and paint window; later shapes overdraw earlier ones.',
  },
  {
    command: 'generate-height-from-paint',
    rule: 'textureId must name an existing texture (missing-texture on textureId); any part mapped into the page that is locked or hidden rejects with part-locked on textureId (shared-page guard) before seeding. scope selects page/face/rect exactly (invalid-relief-scope at shape validation when the scope kind is unknown or the faceId/rect pairing is wrong); a face scope must name a mapped face already using this texture, and an empty seeded scope rejects invalid-relief-scope at scope. Seeding reuses the editor luminance seed (it reads colour once, alpha-0 and out-of-scope texels keep existing height); a scope counting over 1048576 texels rejects relief-edit-too-large. strength, when present, must be finite in [0,4] (invalid-relief-strength). A prior PNG normal layer is replaced entirely by the seeded height. One undo step; colour bytes are never written.',
  },
  {
    command: 'draw-height-shape',
    rule: 'The target face must resolve to a mapped face (same resolution failures as draw-face-shape) and every part mapped into its page must be unlocked/visible (part-locked on the face target, shared-page guard). value must be an integer 0-255 (invalid-height-value). Image-space endpoints must lie inside the texture (invalid-pixel-coordinate); candidate texel visits over 1048576 reject relief-edit-too-large before any texel is written. A page with no surface layer gains a neutral height layer first; a page carrying an imported PNG normal map rejects missing-relief on the face target. Shapes clip to the face UV coverage; colour texels are untouched. One undo step.',
  },
  {
    command: 'set-relief-strength',
    rule: 'textureId must name an existing texture (missing-texture) carrying a surface layer (missing-relief otherwise); any mapped locked/hidden part rejects part-locked on textureId. strength must be finite in [0,4] (invalid-relief-strength at shape validation). Only strength changes; source bytes, enabled flag and colour are untouched. An identical strength is a no-op. One undo step.',
  },
  {
    command: 'set-relief-enabled',
    rule: 'textureId must name an existing texture (missing-texture) carrying a surface layer (missing-relief otherwise); any mapped locked/hidden part rejects part-locked on textureId. enabled must be a boolean. Only the enabled flag changes; source bytes and strength are untouched. Re-applying the current flag is a no-op. One undo step.',
  },
  {
    command: 'remove-relief',
    rule: 'textureId must name an existing texture (missing-texture); any mapped locked/hidden part rejects part-locked on textureId. Removing an absent layer is a no-op; otherwise only the surface layer is dropped and colour paint is untouched. One undo step restores the layer.',
  },
  {
    command: 'paint-pattern',
    rule: 'Explicit targets only (exactly one of faceId, faceRef or selector; no slot is allocated): a selector resolving more than 64 faces, or any resolved face that is locked or unmapped, aborts the whole command before any write, and the summed candidate texel visits over budget reject paint-cost-exceeded. Alternating (parity) cells keep their texels.',
  },
  {
    command: 'industrial-panels',
    rule: 'Explicit targets only (exactly one of faceId, faceRef or selector; no slot is allocated): a selector resolving more than 64 faces, or any resolved face that is locked (part-locked) or unmapped, aborts the whole command before any write, and the summed candidate texel visits over budget reject paint-cost-exceeded at commands[i].seed. Panels are generated deterministically per face (face-specific mulberry32 sub-stream from seed, row-major pitch grid clipped to face coverage, palette colours taken cyclically in traversal order); equal seed and input produce equal bytes, and non-panel cells keep their texels.',
  },
  {
    command: 'duplicate-group',
    rule: 'The source root must be an existing group (unknown-group; a part id reports it is a part, not a group). A locked ancestor, subgroup or descendant part rejects part-locked; any authored key on a subtree part or group rejects keyed-subtree (copied parts start without animation tracks and keys are never silently dropped); any Shared Rig control in the subtree rejects duplicate-group-rig-member. Generated ids are ${idPrefix}-${sourceId} and must be unused and within the stable-id length (duplicate-id / invalid-id at idPrefix, preflighted). Subtree parts/faces/vertices are preflighted against the shared expansion budgets (expansion-budget-exceeded) before creation; nothing is created on failure.',
  },
  {
    command: 'set-instance-material-override',
    rule: 'copyRootId must resolve to a live link (copy root or any mapped copy node/face id) or reject unknown-instance on copyRootId. sourceMaterialId and (when non-null) replacementMaterialId must name existing named materials or reject unknown-material on the offending field before any write; null replacement clears the override. The override is stored on the link by source material id, applied immediately to this copy\'s faces (re-resolved from current source bindings) and re-applied last on refresh-instances; other copies and the source keep their bindings. One undo step.',
  },
  {
    command: 'set-instance-paint-override',
    rule: 'copyRootId must resolve to a live link (copy root or any mapped copy node/face id) or reject unknown-instance on copyRootId. faceIds must hold 1-64 distinct mapped copy face ids of that instance: a face outside the link rejects foreign-face; a solid/unmapped face rejects unmapped-face; an unknown face rejects unknown-face, all before any write. The override is stored on the link as source part id -> source face ids (manifest v25) and makes refresh-instances skip exactly those mapped faces, so their independently painted texels survive; every other mapped face keeps following the source. Texture paint on an overridden face outranks named-material overrides (mapped appearance precedence unchanged) without changing stored material bindings. Other copies and the source are untouched; an identical selection is a no-op; one undo step restores the previous selection.',
  },
  {
    command: 'clear-instance-paint-override',
    rule: 'copyRootId must resolve to a live link (copy root or any mapped copy node/face id) or reject unknown-instance on copyRootId. faceIds, when supplied, must hold 1-64 distinct currently overridden copy face ids (unknown-face otherwise); omitted clears every paint override on that link. Clearing only drops the protection records: texels are not rewritten until the next refresh, so no paint is lost by undo and other links are untouched. One undo step; an empty result for an already-clear link is a no-op.',
  },
  {
    command: 'refresh-instances',
    rule: 'copyRootId, when supplied, must resolve to a live link (copy root or any mapped copy node/face id) or reject unknown-instance on copyRootId; omitted refreshes every live link. Topology must be unchanged per link: the current source subtree node set must equal the correspondence keys, every mapped destination node must exist with matching kind, per-part vertex counts must match, the source face set must equal the face correspondence keys, and each mapped face loop must correspond by vertex index — any mismatch (including a missing source or destination) rejects topology-mismatch on copyRootId and preserves the whole pre-edit document. Every stored paint override must still resolve to a live source part+face and mapped destination face with a representable rect or the whole command rejects paint-override-conflict naming the orphaned ids without dropping paint. Refresh copies source-local transforms (all mapped nodes except the copy root, whose placement is kept) and vertex positions by index into the stable destination ids, propagates mapped slot pixels via face correspondence (rect sizes must match per mapped pair, destination UV placement preserved) except for overridden faces whose authored pixels are preserved, and named-material bindings (unmapped pairs also take source baseColor), then advances the stored signature to the recomputed source signature (which also covers mapped paint). Locked destination nodes reject part-locked. Detached copies have no link and are never touched.',
  },
  {
    command: 'make-unique',
    rule: 'copyRootId must resolve to a live instance link (the copy root, or any mapped copy node/face id of that instance); unknown or unlinked targets reject unknown-instance on copyRootId and preserve the whole document. Detaching clears only that one link record: meshes, transforms, textures and other links are untouched, and one undo step restores the link. While a link is live, geometry/paint/animation edits to its descendants (and deletion of mapped source nodes) reject linked-instance with a make-unique hint; explicit root placement (transform-group/set-world-transform/pivot/rotate/align family on the copy root), material overrides (assign-material/detach-material) and make-unique itself stay allowed.',
  },
  {
    command: 'instance-group',
    rule: 'groupId must name an existing group in the working document (unknown-group; a part id is the wrong kind). linked, when supplied, must be a boolean (invalid-link-mode otherwise); true additionally records one source link per copy (node/face correspondence + source signature) persisted at manifest v18. placements is 1..64 named poses {id, position, rotation?, scale?, name?} with unique ids (duplicate-id at the later placements[i].id); the pose replaces each copy root transform (omitted rotation/scale keep source root values) and every generated id `${placementId}-${sourceId}` must be unused and within the stable-id length (duplicate-id / invalid-id at placements[i].id, preflighted across all placements before the first copy). Locks, authored keys and Shared Rig membership reject exactly as duplicate-group (part-locked / keyed-subtree / duplicate-group-rig-member on groupId); expansion budgets sum parts/faces/work over every placement (expansion-budget-exceeded on groupId). Any failure preserves the whole pre-edit document; the stamp is one undo step and affected ids list every copied group, part and face.',
  },
  {
    command: 'randomize-vertices',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). seed must be a safe integer in 0..4294967295 (invalid-seed) feeding a mulberry32 stream (integer ops only; never Math.random): vertices are visited in stored mesh order, each unpinned vertex draws x, y, z in turn mapped to (2u-1)*amplitude[axis] with u = draw/4294967295, and pinned vertices (unknown-vertex when not on the part) stay fixed consuming no draws. amplitudes are strict finite {x,y,z} components >= 0 (invalid-amplitude); all-zero is a no-op after target validation. A displaced face whose normal collapses or inverts relative to its source normal (previously non-degenerate) rejects collapsed-geometry on amplitudes before anything is published. Topology, UVs and paint are preserved; affected reports the part, moved vertices in mesh order and incident faces in mesh order.',
  },
  {
    command: 'taper-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). axis is x|y|z (invalid-axis). Exactly one form: legacy startFactor+endFactor (finite and > 0, invalid-taper-factor; zero rejects) or profile (2-64 knots {t, scale:[a,b], in?, out?} with strictly increasing t including endpoints 0 and 1, finite strictly positive scale/handle pairs, invalid-taper-profile; D02 interpolation, linear default, invalid-taper-interpolation for other modes, bezier requires out/in handles per gap). Mixing forms, or interpolation/region without profile, rejects invalid-taper-form on the offending field. Scale pairs follow the S02 cyclic transverse order for axis (z:[x,y], x:[y,z], y:[z,x]); a profile peaking inside the interval bulges the part. Optional region {axis,min,max,falloff?} (profile form only) gates by smoothstep weights: 0 outside [min,max], 1 beyond the fade, min<max and 0<=falloff<=half-span required (invalid-taper-region), zero falloff selects the inclusive interval, omission is full weight. Each vertex keeps its axial coordinate; t is its normalized axial position over the part bounds extremes (legacy factors interpolate linearly start->end; profile scales interpolate per D02) and the two transverse axes scale about their bounds centres, blended toward identity by the region weight. Topology, face ids, UVs and paint are preserved; only positions change. A degenerate zero-extent axis or start=end=1 is a no-op after target validation. A tapered face whose normal collapses or inverts relative to its source normal (previously non-degenerate), a nonpositive interpolated scale, or a non-finite result, rejects collapsed-geometry (on startFactor in the legacy form, on profile in the profile form) before anything is published. Affected reports the part, moved vertices in mesh order and incident faces in mesh order.',
  },
  {
    command: 'distribute-details',
    rule: 'partId must name an existing unlocked detail part (unknown-part; a group id is the wrong kind; part-locked, including locked ancestors). Exactly one target mode: faceIds (1..64 distinct stored ids) XOR selector; both rejects invalid-face-reference at selector, neither is missing-field. Resolved faces over 64 reject face-selector-too-large; unknown faces reject unknown-face at their index; faces on locked parts or locked ancestors reject part-locked. seed is a safe integer 0..4294967295 (invalid-seed) feeding the mulberry32 stream: per attempt draws face-by-world-area, then two barycentric samples (sqrt trick), and after acceptance one scale draw when scaleRange is present; equal seed+input reproduces identical anchors. count is 1..256 (invalid-count). minSeparation, when present, is finite >= 0 (invalid-separation) enforced in world space with at most 100 attempts per copy and 4096 per command; exhaustion rejects distribute-placement-failed on count leaving no copies. alignToNormal rotates +Y to the sampled face normal via the shortest-arc helper. Copies follow duplicate-part semantics under the source parent, preflighted against the shared expansion budgets summed over all copies (expansion-budget-exceeded on count).',
  },
  {
    command: 'connect-points',
    rule: 'primitive must be box or cylinder. from/to are strict finite world vec3 records; size must be finite and > 0 (invalid-dimensions); segments, when present, is 8/16/32 and pairs only with cylinder (invalid-segments); partId, when present, is a caller-supplied stable id unused across parts and groups (duplicate-id). The strut is posed by midpoint, shortest-arc signed-axis rotation from +Y to the normalized direction (deterministic roll), and scale transverse-size x length, so its ends land exactly on both endpoints. With parentGroupId the endpoints convert world->parent-local and the local transverse size divides by the parent uniform scale; a singular parent rejects singular-parent and a non-similarity (non-uniform scale/shear) parent world matrix rejects parent-shear on parentGroupId, as does a locked parent chain (part-locked). Coincident endpoints reject zero-extent on to. One undo step; affected reports the new part.',
  },
  {
    command: 'bend-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). axis and transverseAxis are x|y|z and must differ (invalid-axis on transverseAxis). angleDegrees must be finite with |angle| <= 180 (invalid-bend-angle); zero is an explicit no-op returning the identical document after validation. The longitudinal axis maps to a circular arc centred on the bounds midpoint with radius = axial extent / |angle in radians|; the transverse axis is radial offset from the centerline (topology/UVs/paint preserved, third axis unchanged). Inner radius (radius minus max transverse deviation from centre) must be strictly positive, and a bent face whose normal collapses or inverts relative to its source normal (previously non-degenerate), or a non-finite result, rejects collapsed-geometry on angleDegrees before anything is published. Affected reports the part, moved vertices in mesh order and incident faces in mesh order.',
  },
  {
    command: 'twist-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). axis is x|y|z (invalid-axis). angleDegrees must be finite with |angle| <= 360 (invalid-twist-angle); zero is an explicit no-op returning the identical document after validation. Each vertex rotates in the plane transverse to axis about the transverse bounds centres by angleDegrees * normalized axial position over the current part bounds extremes * region weight (0 at the minimum axial extreme, full angle at the maximum), right-handed about the positive axis direction in the S02 cyclic transverse order (z:[x,y], x:[y,z], y:[z,x]: u\' = u cos - v sin, v\' = u sin + v cos). Optional region {axis,min,max,falloff?} gates by smoothstep weights: 0 outside [min,max], 1 beyond the fade, min<max and 0<=falloff<=half-span required (invalid-twist-region), zero falloff selects the inclusive interval, omission is full weight. Axial coordinates, topology, face ids, UV corner order, paint and materials are preserved; only positions change. A degenerate zero-extent axis or a fully pinned region is a no-op after target validation. A twisted face whose normal collapses or inverts relative to its source normal (previously non-degenerate), or a non-finite result, rejects collapsed-geometry on angleDegrees before anything is published. Affected reports the part, moved vertices in mesh order and incident faces in mesh order.',
  },
  {
    command: 'shear-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). axis and transverseAxis are x|y|z and must differ (invalid-axis on transverseAxis). factor must be finite and signed (invalid-shear-factor); zero is an explicit no-op returning the identical document after validation. Each vertex moves along transverseAxis by factor * (axial coordinate - axial bounds midpoint) * region weight in part-local space, so opposite rings offset equally in opposite directions and the midpoint ring stays fixed. Optional region {axis,min,max,falloff?} gates by smoothstep weights: 0 outside [min,max], 1 beyond the fade, min<max and 0<=falloff<=half-span required (invalid-shear-region), zero falloff selects the inclusive interval, omission is full weight. Axial and third-axis coordinates, topology, face ids, UV corner order, paint, materials, part transform, pivot and parent are preserved; only part-local positions change. A degenerate zero-extent axis or a fully pinned region is a no-op after target validation. A sheared face whose normal collapses or inverts relative to its source normal (previously non-degenerate), or a non-finite result, rejects collapsed-geometry on factor before anything is published. Affected reports the part, moved vertices in mesh order and incident faces in mesh order.',
  },
  {
    command: 'smooth-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). iterations must be a safe integer in 1..16 (invalid-smooth-iterations) simultaneous passes, each reading only the previous pass buffer so results are storage-order independent; strength must be finite in [0,1] (invalid-smooth-strength), zero an exact no-op after validation. Each movable vertex moves strength * region weight toward the average of its indexed mesh neighbours; boundary vertices (edges used by exactly one face), region-weight-0 vertices and isolated vertices never move but pinned neighbours still anchor averages. Optional region {axis,min,max,falloff?} gates by smoothstep weights computed once from initial positions: 0 outside [min,max], 1 beyond the fade, min<max and 0<=falloff<=half-span required (invalid-smooth-region), zero falloff selects the inclusive interval, omission is full weight. Arithmetic work iterations x (vertices + neighbour entries) preflights against the cumulative 32768 modifier-work cap summed over every smooth-part in the batch (expansion-budget-exceeded on iterations) before any pass runs; strength 0 charges no work. A face referencing an unknown or duplicate vertex id, or a self-edge, rejects invalid-topology on partId. Topology, face ids, UV corner order, paint, smooth-shading flags, materials, part transform, pivot and parent are preserved — face shading stays independent of the relaxation; only part-local positions change. A relaxed face whose normal collapses or inverts relative to its source normal (previously non-degenerate), or a non-finite result (including an overflowing neighbour sum), rejects collapsed-geometry on strength before anything is published. A fully pinned or isolated mesh is a no-op after target validation. Affected reports the part, moved vertices in mesh order and incident faces in mesh order.',
  },
  {
    command: 'displace-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). seed must be a safe integer in 0..4294967295 (invalid-displace-seed) feeding the mulberry32 stream (integer ops only; never Math.random): vertices are visited in stored mesh order and every vertex draws exactly one sample, mapped to signed noise (2u-1) with u = draw/4294967295, whatever its region weight, so a vertex noise depends only on its stored index and equal seed+input repeats exactly after undo while different seeds differ. amplitude must be finite and signed (invalid-displace-amplitude): each vertex moves amplitude x signed noise x region weight along the averaged unit normal of its incident faces computed from the original geometry (unit per-face Newell normals, averaged then normalized; degenerate faces contribute nothing), so |offset| <= |amplitude|, negative amplitude flips the relief, and curved stations move along their local normal — this is not randomize-vertices Cartesian jitter and smoothShading flags are neither read nor written. Optional region {axis,min,max,falloff?} gates by smoothstep weights computed from initial positions: 0 outside [min,max], 1 beyond the fade, min<max and 0<=falloff<=half-span required (invalid-displace-region), zero falloff selects the inclusive interval, omission is full weight. A vertex that would move (nonzero amplitude, weight > 0) but has no incident usable normal or cancelling incident unit normals (sum magnitude <= 1e-12) rejects ambiguous-normal on partId before anything is published; region-pinned vertices never need a normal. A face referencing an unknown or duplicate vertex id, or repeating a corner, rejects invalid-topology on partId. Topology, face ids, UV corner order, paint, smooth-shading flags, materials, part transform, pivot and parent are preserved — face shading stays independent; only part-local positions change. A displaced face whose normal collapses or inverts relative to its source normal (previously non-degenerate), or a non-finite result (including overflow), rejects collapsed-geometry on amplitude before anything is published. Zero amplitude and an empty part are exact no-ops after validation (zero amplitude never needs normals). Affected reports the part, moved vertices in mesh order and incident faces in mesh order. One undo step; previewable through the copy-on-write planner.',
  },
  {
    command: 'subdivide-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). axis is x|y|z (invalid-axis). segments must be a safe integer in 2..64 (invalid-segments). The part must be a straight extrusion along axis: planar convex quad walls with two vertices on each opposing end plane, axial edges parallel to the axis (matching transverse end coordinates), optional planar end caps on an end plane, no vertex between the end planes, every vertex referenced, and no edge with more than two incident faces or walked twice in one direction; anything else (tapered, warped, bow-tie, triangle walls, intermediate rings, cap-only or zero-extent meshes) rejects unsupported-geometry on partId before anything is built. Each wall becomes `segments` ordered strips at uniform axial planes; each distinct axial edge cut is created once and shared by all neighbouring strips (one shared vertex per edge per cut — a capped box at 8 segments gives 36 vertices and 34 faces, closed incidence preserved). The first strip retains the source face id; later strips get `${faceId}-sub-${n}` ids and inserted vertices `${loVertexId}-sub-${k}` ids, claimed collision-safely against document-wide id sets. Mapped UVs interpolate per face edge (seams keep distinct UVs); slot, material and appearance carry over; end caps and original vertices are retained by reference. Full replacement counts preflight the generated-mesh caps (8192 vertices, 4096 faces, 16384 corners) and the batch expansion ledger (new strip faces and inserted vertices) with expansion-budget-exceeded on segments before construction. A strip that would collapse or invert, or a non-finite cut/UV, rejects collapsed-geometry on segments. Affected reports the part, inserted vertices in creation order and rebuilt strip faces in output order. One undo step.',
  },
  {
    command: 'shell-part',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked). thickness must be finite and strictly positive (invalid-thickness). The part must be a single connected, consistently wound planar sheet of solid faces with one simple convex boundary cycle, every vertex referenced, no edge on more than two faces or walked twice in one direction; mapped faces, nonplanar sheets, holes (multiple boundary cycles), concave boundaries, duplicate edges, disconnected sheets and closed solids reject unsupported-geometry on partId before anything is built. Front faces keep their ids and objects; one inner vertex per original (`${vertexId}-shell`) is offset inward against the sheet normal by thickness and shared across every incident inner face (never per-polygon offsets, so shared edges cannot gap); each face gains a reversed inner copy (`${faceId}-shell`) copying its appearance; rim quads bridge only boundary edges in cycle order (`${fromVertexId}-shell-${toVertexId}`, outward [from, from-inner, to-inner, to]) copying the owning face appearance, a deterministic solid. Ids are claimed collision-safely against document-wide sets. Full replacement counts preflight the generated-mesh caps (8192 vertices, 4096 faces, 16384 corners) and the batch expansion ledger (inner vertices plus inner/rim faces) with expansion-budget-exceeded on thickness before construction; the built solid is rechecked for closed directed incidence and positive signed volume (collapsed-geometry on thickness). Transform, pivot, parent, tracks and materials are preserved. Affected reports the part, inner vertices in stored order and generated faces in output order. One undo step; previewable.',
  },
  {
    command: 'conform-part',
    rule: 'partId (source) and targetPartId must name distinct existing parts (unknown-part on the offending field, a group id is the wrong kind; invalid-target on targetPartId when equal). The source must be unlocked (part-locked on partId); the target is read-only, never modified, and may be locked. axis is x|y|z (invalid-axis); direction is exactly 1 or -1 (invalid-direction; the schema integer bound admits 0, rejected here); maxDistance must be finite and > 0 in source-local units (invalid-max-distance). Target triangles (stored face order, then triangulateFace order) are transformed into source space through the relative world matrix inverse(sourceWorld) x targetWorld, composing each part parent chain, so nested transformed groups align exactly; a singular source or target world matrix (determinant vanishing against column norms, or non-finite) rejects singular-transform on the offending partId/targetPartId. Search work source vertices x target triangles preflights the cumulative 32768 modifier-work cap before any ray runs (expansion-budget-exceeded on targetPartId). Each source vertex moves along the signed axis to its closest nonnegative hit (ties keep the earliest triangle); any vertex with no hit, or whose nearest hit exceeds maxDistance, rejects no-hit on targetPartId leaving positions and paint untouched. Duplicate source/target vertex ids and target faces referencing unknown vertices reject invalid-topology on the offending part. Topology, face ids, UVs, paint, materials, transforms, pivots and parents are preserved; only source positions change. A face whose normal collapses or inverts against its source normal, or a non-finite result, rejects collapsed-geometry on maxDistance. Affected reports the source part, moved vertices in mesh order and incident faces in mesh order (never the target). One undo step; previewable.',
  },
  {
    command: 'bridge-loops',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked on partId). loopA and loopB must each hold 3-32 distinct stored vertex ids on that part, equal in length and disjoint (invalid-vertex-ids at shape validation; unknown ids and cross-loop repeats reject unsupported-geometry on the offending loop field). Each loop must be an open boundary cycle: every cyclic edge incident to exactly one face, every loop vertex touching exactly two boundary edges; closed loops, occupied stitch edges (loopA[i]-loopB[i] already an edge), nonmanifold input (an edge on more than two faces or walked twice in one direction) and ambiguous pinch vertices reject unsupported-geometry on the loop field. The loops must traverse in opposite senses against their adjacent face walks (wrong-direction rejects unsupported-geometry on loopB); strips then walk each boundary edge opposite its existing face, so no adjacent winding flips. Coincident loop corners and collapsed/reversed strips reject collapsed-geometry on loopA. Planar strips stay quads; warped strips split along corners 0-2 (S01 rule). Existing faces/vertices/paint are retained verbatim; bridge faces are solid with `${loopA[i]}-bridge-${loopB[i]}` ids (split seconds `${base}-b`), colour from baseColor or the first loopA edge owner. Counts preflight the generated-mesh caps and batch ledger (expansion-budget-exceeded on loopA). Affected reports the part and bridge faces in strip order. One undo step; previewable.',
  },
  {
    command: 'allocate-face-region',
    rule: 'partId must name an existing unlocked part (unknown-part, part-locked); faceId must name a solid unmapped face on it (unknown-face, already-mapped); textureId must be unoccupied (duplicate-id). Width/height are integers 1-4096 with at most 8388608 pixels total (invalid-sheet-size, validated pre-allocation). The face is projected over the entire new sheet rect (full-bleed, no aspect padding); a zero-area projection rejects zero-projection-area. The new sheet is imported-kind with clamp sampling like create-paint-sheet; existing atlas pages and their pixels are never touched.',
  },
  {
    command: 'wrap-around',
    rule: 'detailPartId and cylinderPartId must each name an existing unlocked part (unknown-part with the offending field; a group id is the wrong kind; part-locked on the locked id field). The cylinder must expose at least five qualifying side facets (corners at one radius from its Y axis, outward normals perpendicular to the axis, one shared radius) or the command rejects incompatible-cylinder on cylinderPartId before creating anything. startAngleDegrees is finite (normalized mod 360) and sweepDegrees finite in (0, 360] (invalid-wrap-range); a facet is selected when its center angle offset from the start (mod 360) is within the sweep, and axialOffset (default 0) is finite (invalid-wrap-range). Copies follow duplicate-part semantics (fresh ids `${idPrefix}-${k}` in facet mesh order, independent paint, no animation tracks, generated-id collisions reject duplicate-id on idPrefix preflighted) and are placed parented like the cylinder: pivot at facet center plus axial offset along the cylinder axis, local +Y aligned to the outward facet normal. Copy counts preflight the shared expansion budgets (expansion-budget-exceeded on idPrefix); any failure preserves the whole pre-edit document. The cylinder and detail sources are never modified. One undo step.',
  },
  {
    command: 'panelize-quad',
    rule: 'partId must name an existing unlocked part (unknown-part; a group id is the wrong kind; part-locked) and faceId one of its faces (unknown-face, with a distinct message for a foreign face). The face must have exactly four corners forming a convex planar quad: warped (non-coplanar), non-convex or degenerate quads reject invalid-panel-quad on faceId before anything is created. rows/columns are integers 1..64 (invalid-panel-grid); gap is a finite cell fraction in [0, 0.5) (invalid-panel-gap); thickness is finite and >= 0 (invalid-panel-thickness). The source part is preserved byte-identically (only read); plates are new independent parts in the new output group (groupId and every derived plate id must be unused: duplicate-id on groupId, preflighted). Plate corners are bilinear inset rects of the quad loop raised along its normal; plate count/faces/work preflight the shared expansion budgets (expansion-budget-exceeded on rows) and a failure creates no group or plates. Affected reports the output group and every plate part. One undo step.',
  },
  {
    command: 'extrude-profile',
    rule: 'outline is a simple 2D polygon of 3..32 finite points validated by the shared sweep-section rules: duplicate consecutive points, zero signed area (degenerate-sweep-section) and self-intersecting outlines including bow ties (self-intersecting-sweep-section on outline) reject before creation; signed-area sign defines facing exactly as sweep-profile (CCW outward/positive volume, CW flipped). offset is a strict finite vec3 and must be nonzero (invalid-extrusion-offset). sectionAxis, when present, is an exact finite nonzero {x, y, z} direction (invalid-section-axis on sectionAxis.<axis> for a non-finite component, on sectionAxis for shape/zero/parallel problems): it replaces only the initial normal (unit hint projected perpendicular to offset, normalized, binormal = normal x offset) while caps and winding stay unchanged, and a hint parallel to offset rejects; omitted keeps the legacy frame byte-identical. The mesh is the sweep builder over the two-station path [origin, offset] with caps on (one band per outline edge plus 2 cap ngons); generation preflights the shared expansion budgets (expansion-budget-exceeded on offset) and publishes nothing on failure. Position/rotation/scale follow add-part; the part id is the optional caller-supplied partId when present (stable id, unique across parts and groups in the working document, duplicate-id on partId, later commands in the batch may target it), otherwise deterministic (`part-extrude-r{baseRevision}-{index}`).',
  },
  {
    command: 'detail-preset',
    rule: 'preset must be one of vent/access-cover/machinery/conduit (invalid-preset); groupId and idPrefix must be stable ids (groupId unused and every generated part id unused across parts and groups: duplicate-id, with invalid-id when a generated id would exceed 128 characters); groupName, when present, is nonblank and at most 120 code points. Exactly one target mode: faceIds (1..64 distinct stored ids) XOR selector; both rejects invalid-face-reference at selector, neither is missing-field. Resolved faces over 64 reject face-selector-too-large; unknown faces reject unknown-face at their index; faces on locked parts or locked ancestors reject part-locked. parentGroupId must name an existing group (unknown-group / invalid-parent) and a locked ancestor rejects part-locked. seed is a safe integer 0..4294967295 (invalid-seed) feeding the mulberry32 stream: per attempt draws a face-by-world-area triangle, then two barycentric samples, so equal seed+input reproduces identical anchors. density is finite in (0, 4096] (invalid-density); clearance, when present, is finite >= 0 (invalid-separation); maxCount is an integer 1..256 defaulting to 64 (invalid-count); scale is finite > 0 (invalid-dimensions); keepOuts is at most 32 strict { min, max } world boxes (invalid-bounds). Faces on hidden parts, degenerate/unsupported faces and faces whose best measured inward distance is below clearance + preset footprint are skipped and reported by the planner preview rather than mutating the surrounding district; when no face can host a copy the command rejects no-detail-faces on the target field. Plans ceil(eligibleArea*density) copies capped by maxCount; anchors stay clearance + footprint from face boundary edges and clearance + 2*footprint apart, and anchors inside any keep-out box (boundary inclusive) resample within 100 attempts per copy and 4096 per command; exhaustion rejects distribute-placement-failed on density leaving no parts. Presets build through the shared panel-plate and primitive builders; paired conduit copies add one connect-points-pose cylinder run each. Source parts are read-only (geometry, textures and transforms preserved); only the new output group and fresh flat parts are appended. Generation is preflighted against the shared expansion budgets (faces per command; generated parts, faces and work summed with earlier commands: expansion-budget-exceeded on density). One undo step.',
  },
  {
    command: 'set-camera-key',
    rule: 'cameraId must name an existing saved camera (unknown-camera) and clipId an existing clip (unknown-clip). Locked cameras reject camera-locked. frame must lie within the clip endFrame (frame-out-of-range). The key lens must match the camera projection: perspective requires finite fovDegrees in (0,180) and forbids orthoHeight; orthographic requires finite positive orthoHeight and forbids fovDegrees (invalid-lens). coordinateSpace world (default) converts eye/rotation/focus through the shared binding encoder into stored camera-key space; binding stores them directly. Identical key is a no-op. One undo step; model tracks and scene objects are untouched.',
  },
  {
    command: 'replace-camera-keys',
    rule: 'cameraId/clipId must exist (unknown-camera/unknown-clip) and the camera must be unlocked (camera-locked). startFrame <= endFrame <= clip endFrame (frame-out-of-range); keys must hold 1-256 full keys with distinct frames inside [startFrame,endFrame] (key-collision for duplicate frames, frame-out-of-range for out-of-range keys) and matching projection lenses (invalid-lens). coordinateSpace world converts every explicit key independently through the shared binding encoder; binding stores keys directly. Keys outside the range and all model tracks are preserved; identical replacement is a no-op. One undo step.',
  },
  {
    command: 'move-camera-key',
    rule: 'cameraId/clipId must exist and the camera must be unlocked (camera-locked). fromFrame must hold a key (missing-key) and toFrame must lie within the clip endFrame (frame-out-of-range) and be unoccupied (key-collision). Identical frame is a no-op. One undo step; model tracks are untouched.',
  },
  {
    command: 'delete-camera-key',
    rule: 'cameraId/clipId must exist and the camera must be unlocked (camera-locked). frame must hold a key (missing-key). Removing the last key removes the empty camera track. One undo step; model tracks are untouched.',
  },
  {
    command: 'bind-camera',
    rule: 'At least one of attachmentNodeId or aimNodeId is required; node ids must name existing parts or groups (unknown-node); offset/space/rotation/roll fields require their node. cameraId must exist (unknown-camera) and be unlocked (camera-locked); clipId when present must exist (unknown-clip) and frame must lie within the clip (frame-out-of-range). Omitted offsets are derived in the declared local (default) or world space to preserve world placement at frame; existing clip camera keys are converted into binding space so keyed placement is preserved. One undo step; scene objects and model tracks are untouched.',
  },
  {
    command: 'detach-camera',
    rule: 'cameraId must exist (unknown-camera) and be unlocked (camera-locked); optional clipId must exist (unknown-clip) and frame must lie within the clip (frame-out-of-range). Bakes the resolved world pose at frame into the saved record and converts every clip camera key to world space, inserting a key at frame when the camera lane is keyed between keys; a camera with no binding is a no-op. One undo step; scene objects and model tracks are untouched.',
  },
  {
    command: 'create-bezier-route',
    rule: 'route must be a JSON object (invalid-bezier-route) that fully validates as a BezierPathRecord through the editor validator (anchors, handles, degenerate length, distance-curve cross-checks) at shape validation; a local route parentId must name an existing node in the working document (unknown-node); duplicate route ids reject duplicate-id. One undo step at format 45.',
  },
  {
    command: 'modify-bezier-route',
    rule: 'routeId must name a persisted route (unknown-route); route must fully validate as a BezierPathRecord (invalid-bezier-route) with route.id equal to routeId (invalid-bezier-route on mismatch); local parents must exist (unknown-node). Whole-record replace in one undo step.',
  },
  {
    command: 'delete-bezier-route',
    rule: 'routeId must name a persisted route (unknown-route); any path constraint or camera rig still referencing it rejects route-in-use. One undo step.',
  },
  {
    command: 'create-path-constraint',
    rule: 'constraint must be a JSON object (invalid-path-constraint) that preflights against the working document through the editor preflight: subject/target/anchor existence (unknown-node), clip scope existence (unknown-clip), route existence against the persisted route collection (unknown-route), anchor topology witnesses, dependency order (cycles, observes-descendant, duplicate active subjects) and budgets, all coded in the message. Duplicate constraint ids reject duplicate-id. One undo step at format 45.',
  },
  {
    command: 'modify-path-constraint',
    rule: 'constraintId must name a persisted constraint (unknown-constraint); the replacement must preflight exactly like create-path-constraint with constraint.id equal to constraintId. Whole-record replace in one undo step.',
  },
  {
    command: 'delete-path-constraint',
    rule: 'constraintId must name a persisted constraint (unknown-constraint). One undo step.',
  },
  {
    command: 'create-camera-rig',
    rule: 'rig must be a JSON object (invalid-camera-rig) that ownership-preflights against the working document through the editor preflight: camera/clip existence (unknown-camera / unknown-clip), subject/node/route existence (unknown-node / unknown-route / unknown-subject in message), profile/channel rules, binding conflicts, lens/projection match and duplicate sibling owners. Duplicate rig ids reject duplicate-id. One undo step at format 45.',
  },
  {
    command: 'modify-camera-rig',
    rule: 'rigId must name a persisted rig (unknown-rig); the replacement must ownership-preflight exactly like create-camera-rig with rig.id equal to rigId. Whole-record replace in one undo step.',
  },
  {
    command: 'delete-camera-rig',
    rule: 'rigId must name a persisted rig (unknown-rig). One undo step.',
  },
  {
    command: 'bake-camera-rig',
    rule: 'rigId must name a persisted rig (unknown-rig); clipId defaults to the rig clipId scope and unknown clips reject unknown-clip (an unscoped rig without clipId rejects unknown-clip). The bake plans through the shared rig planner against the working document (routes/constraints from the document collections): locked cameras and over-budget bakes reject invalid-camera-rig with the planner code in the message; existing keys inside the range require confirmReplace:true. The rig record is retained; baked keys are ordinary editable camera keys. One undo step.',
  },
  {
    command: 'apply-art-profile',
    rule: 'profileId (omitted = legacy bypass), tier (full|reduced|minimal), output (interactive|final|offline), optional capabilities JSON object and dryRun boolean are checked at shape validation (invalid-art-profile). On apply, planArtProfile validates the profile version/diff and resolves quality-tier downgrades; final/offline output refuses any downgrade with art-profile-final-tier-unsupported rather than silently substituting. Interactive downgrades report named diagnostics and apply the adapted patch as one undo step; dryRun:true returns a bounded receipt on artProfilePlans without mutating or adding a history entry.',
  },
  {
    command: 'bake-path-constraints',
    rule: 'clipId and constraintId are exact stored ids (unknown-clip / unknown-constraint). Inclusive startFrame/endFrame default to the constraint pathStartFrame (or 0) and clip endFrame; endFrame must exceed startFrame (invalid-frame). confirmReplace is required when the constrained subject track has keys inside the range (path-constraint-bake-conflict naming their frames); keys outside the range are always preserved by the merge policy. toleranceMeters > 0, maxFrameStep >= 1, 0 < maxRotationStepDegrees <= 180 and 2 <= maxKeys <= 4096 bound the adaptive bake; exceeding the key budget rejects path-constraint-bake-budget with the planner code preserved in the message. Residuals and key counts ride pathConstraintBakes; one undo step, constraint/route sources retained.',
  },
  {
    command: 'create-supported-aperture',
    rule: 'partId, faceId and mode (inset|recess|passage) are required; optional positive margin/depth/thickness, non-negative bevelWidth, bevelSegments 1-3, and oppositeFaceId for closed passages (invalid-supported-aperture at shape validation). On apply, the G5 pure planner preflights locked/hidden/skinned parts and source/opposite paint locks (mapped to part-locked / unsupported-patch / invalid-supported-aperture), seam crossing, unsafe bevel widths, clearance, sightlines and candidate manifold/winding; all 30 SupportedApertureError codes map to stable DSL codes with the planner code preserved in the message. The cut is ordinary editable mesh (no procedural recipe); inset mode delegates to insetFaceWithPaint with allocations: [] and does not run recess/passage classifyComponent. One undo step.',
  },
  {
    command: 'bind-curved-armor',
    rule: 'binding is a full CurvedArmorBinding JSON object (version 1, invalid-curved-armor at shape validation); manualEditPolicy is preserve (default), reject or overwrite. On apply, support/child existence (unknown-node), locked child (part-locked), duplicate binding/child ids (duplicate-curved-armor-binding) and the 256-binding cap (invalid-curved-armor) are preflighted before publication. Baseline adoption is explicit through binding.lastGeneratedPlacement or manualEditPolicy "overwrite"; default bind never moves the child or fabricates a baseline. The binding is persisted in a curved-armor procedural recipe with ownership and 16-hex signature; one undo step.',
  },
  {
    command: 'reflow-curved-armor',
    rule: 'manualEditPolicy is preserve (default), reject or overwrite (invalid-curved-armor at shape validation). Plans every persisted curved-armor binding through the shared pure planner against working support geometry and child placements; locked children reject part-locked, and planner rejections (anchor-changed, missing-hit, back-facing-hit, manual-edit-conflict, binding-cycle, unsafe-painted-topology, output-cap-exceeded, singular/mirrored/shear transforms) reject invalid-curved-armor with the planner code in the message. Publishes child transforms and updated recipe baselines/signatures as one undo step.',
  },
  {
    command: 'detach-curved-armor',
    rule: 'bindingId must name an existing persisted curved-armor binding (unknown-curved-armor-binding); locked children reject part-locked. Detaches via the pure detach helper (keeping the child transform verbatim), removes the binding and prunes its recipe when empty, one undo step.',
  },
  {
    command: 'pin-curved-armor',
    rule: 'bindingId must name an existing persisted curved-armor binding (unknown-curved-armor-binding); offset is a finite vec3, optional twistDegrees a finite number (invalid-curved-armor at shape validation), and locked children reject part-locked. Applies withCurvedArmorManualOffset, resetting the drift baseline and marking manualPinAwaitingReflow, one undo step.',
  },
  {
    command: 'remap-clip-time',
    rule: 'clipId must name an existing clip in the working document (unknown-clip on apply; a dry run reports the same code inside its summary). operation is exactly one per-kind record: stretch-interval {startFrame >= 0, endFrameExclusive > startFrame, durationFrames > 0}, insert-gap {atFrame >= 0, durationFrames > 0}, or convert-fps {targetFps in 24/30/48/60}; missing/extra/non-integer fields reject invalid-time-remap at shape validation. scope is omitted/{kind:"all"} or {kind:"selected", laneIds} with 1-4096 distinct nonblank lane-id strings (invalid-time-remap-scope at shape validation when empty, duplicated, blank or oversized); unknown selected lanes, an empty selected scope reaching the planner and FPS conversion with a partial scope reject invalid-time-remap-scope natively, and compressing around an out-of-scope lane strands as time-remap-out-of-range. lockedLaneIds, when present, holds 1-4096 distinct nonblank lane ids (invalid-time-remap at shape validation); unknown locks reject unknown-locked-lane and a lock the remap would move (including natively locked cameras derived by the document planner) rejects time-remap-locked. Dry runs (dryRun:true) plan against the working document at the command position, mutate nothing and return a bounded summary on the successful result (timeRemapDryRuns: ok, errors/collisions/warnings capped at 64 listed plus omitted counts carrying both mapped DSL codes and planner codes, planner counts, before/after endpoints, untouched lanes and a capped lane list for scope discovery); planner refusals inside a dry run are reported in the summary, not as batch failures. Applies re-plan in-batch against the working document (never a client-supplied plan) and commit applyTimeRemapPlan\'s single clip replacement as one undo step; the batch baseRevision pin already rejects stale revisions before planning, and the planner\'s content-digest/clock guard maps any residual mismatch to stale-plan. Planner codes map to DSL codes keeping the planner code in the message: invalid-operation/invalid-options -> invalid-time-remap, key-collision -> time-remap-key-collision, locked-dependency -> time-remap-locked, displaced-frame-zero-cut -> time-remap-frame-zero-cut, over-budget -> time-remap-over-budget, unregistered-time-owner -> time-remap-unregistered-owner, empty-scope/unknown-lane/fps-conversion-requires-all-lanes -> invalid-time-remap-scope, out-of-range-after-remap -> time-remap-out-of-range, frame-out-of-range and unknown-clip reused, and invalid-clip/invalid-clip-fps/duplicate-lane/negative-time/invalid-frame/duplicate-source-frame/invalid-camera-cuts/range-overflow/invalid-hold-rational/hold-out-of-range/unknown-locked-lane/owner-kind-mismatch/unsorted-lane/stale-plan/remap-apply-failed carried verbatim. Identity remaps are no-ops returning the working document (no history entry).',
  },
  {
    command: 'set-animation-layer-muted',
    rule: 'clipId and layerId are exact stored nonblank ids and muted is a required boolean (missing-field / invalid-id / invalid-animation-layer-mute at shape validation). On apply, unknown clipId rejects unknown-clip and unknown layerId rejects unknown-animation-layer by name; the layer mute flag is persisted through withAnimationLayerMuted as one undo step, and an equivalent mute state is a no-op. dryRun:true returns bounded affected counts (layers, affectedLayers, poseTracks, propertyTracks, keys) on animationLayerDryRuns without mutating or adding a history entry; refusals ride the summary.',
  },
  {
    command: 'bake-animation-layers',
    rule: 'clipId is an exact stored id; mode is "replace" (default unless newClipId is supplied) or "new-clip"; newClipId (when supplied) is a stable id, name a nonblank display name, maxKeys a nonnegative integer capped at 1000000 defaulting to MAX_BAKED_LAYER_KEYS (16384), and dryRun a boolean. Replace mode bakes the clip in place with the same id and no layers (one undo restores them); supplying newClipId with replace mode rejects invalid-animation-layer-bake. New-clip mode appends a layer-free baked clip with id newClipId or "<clipId>-baked" and leaves the source untouched; an existing target id rejects duplicate-clip. Unknown clipId rejects unknown-clip; a clip with no layers rejects unknown-animation-layer. Estimated output keys above maxKeys reject animation-layer-bake-budget before any clip is produced. Applied bakes return keyCount, appliedLayerIds and fractional-frame residuals on animationLayerBakes; dryRun:true returns bounded affected counts and budget/duplicate refusals on animationLayerDryRuns without mutating.',
  },
  {
    command: 'set-scalar-curve-handle',
    rule: 'clipId, layerId, targetId, property and targetKind are exact stored lane references; frame is a nonnegative safe integer inside the clip, which is one of "in"/"out", and handleFrame/handleValue are required finite numbers (shape codes invalid-id / invalid-frame / invalid-scalar-curve-handle). On apply, unknown clipId rejects unknown-clip, unknown layerId rejects unknown-animation-layer, a missing layer scalar lane rejects unknown-scalar-curve-lane, a missing key at frame or a boundary side without a segment rejects unknown-scalar-curve-key, and a non-scalar/unbounded/non-numeric lane rejects invalid-scalar-curve-handle. Handles propagate cubic easing to the segment owner and clamp monotone in time and into the property domain through setScalarCurveKeyHandle as one undo step; an unchanged handle is a no-op. dryRun:true returns bounded affected counts and refusal codes on animationLayerDryRuns without mutating.',
  },
]

/** Canonical order of the shared `$defs` vocabulary in the published schema. */
export const SHARED_SCHEMA_DEF_NAMES = [
  'stableId',
  'referenceId',
  'clipName',
  'vec3',
  'positiveScale',
  'quaternion',
  'poseRotation',
  'color',
  'imagePoint',
  'facePoint',
  'rigNamespace',
  'extrasRecord',
] as const

/** Map a `$ref`-style field kind to its shared `$defs` name. */
const REF_KIND_TO_DEF: Partial<Record<EditFieldSchemaKind, string>> = {
  stableId: 'stableId',
  referenceId: 'referenceId',
  clipName: 'clipName',
  vec3: 'vec3',
  positiveScale: 'positiveScale',
  quaternion: 'quaternion',
  poseRotation: 'poseRotation',
  color: 'color',
  srgbTriple: 'srgbTriple',
  imagePoint: 'imagePoint',
  facePoint: 'facePoint',
  rigNamespace: 'rigNamespace',
}

function refSchema(defName: string): Record<string, unknown> {
  return { $ref: `#/$defs/${defName}` }
}

/** The published JSON Schema fragment for one shared `$defs` entry. */
function sharedDefSchema(name: string): Record<string, unknown> {
  switch (name) {
    case 'stableId':
      return {
        type: 'string',
        minLength: 1,
        maxLength: MAX_STABLE_ID_LENGTH,
        pattern: STABLE_ID_PATTERN_SOURCE,
      }
    case 'referenceId':
      return { type: 'string', minLength: 1, pattern: '\\S' }
    case 'clipName':
      return {
        type: 'string',
        minLength: 1,
        maxLength: MAX_CLIP_NAME_LENGTH,
        pattern: '\\S',
      }
    case 'vec3':
      return {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y', 'z'],
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          z: { type: 'number' },
        },
      }
    case 'positiveScale':
      return {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y', 'z'],
        properties: {
          x: { type: 'number', exclusiveMinimum: 0 },
          y: { type: 'number', exclusiveMinimum: 0 },
          z: { type: 'number', exclusiveMinimum: 0 },
        },
      }
    case 'quaternion':
      return {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y', 'z', 'w'],
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          z: { type: 'number' },
          w: { type: 'number' },
        },
        anyOf: [
          {
            not: {
              required: ['x', 'y', 'z', 'w'],
              properties: {
                x: { const: 0 },
                y: { const: 0 },
                z: { const: 0 },
                w: { const: 0 },
              },
            },
          },
        ],
      }
    case 'extrasRecord':
      return {
        type: 'object',
        additionalProperties: true,
        description:
          'Bounded extras record: depth at most 8 (root = 1), at most 16 KiB serialized UTF-8, unsafe keys (__proto__/constructor/prototype) rejected at any depth, top-level "_" prefixed keys reserved. Depth/size/key limits are semantic validation performed by the TypeScript editor.',
      }
    case 'poseRotation':
      return {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y', 'z', 'w'],
        description:
          'Exact XYZW record of finite numbers. The quaternion norm must be finite and greater than 1e-8; norm finiteness is semantic validation performed by the TypeScript editor.',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          z: { type: 'number' },
          w: { type: 'number' },
        },
      }
    case 'color':
      return {
        type: 'array',
        minItems: 4,
        maxItems: 4,
        items: {
          type: 'integer',
          minimum: MIN_COLOR_CHANNEL,
          maximum: MAX_COLOR_CHANNEL,
        },
      }
    case 'srgbTriple':
      return {
        type: 'array',
        minItems: 3,
        maxItems: 3,
        items: {
          type: 'integer',
          minimum: MIN_COLOR_CHANNEL,
          maximum: MAX_COLOR_CHANNEL,
        },
      }
    case 'imagePoint':
      return {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y'],
        properties: {
          x: { type: 'integer', minimum: 0, maximum: MAX_SAFE_INTEGER },
          y: { type: 'integer', minimum: 0, maximum: MAX_SAFE_INTEGER },
        },
      }
    case 'facePoint':
      return {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y'],
        properties: {
          x: { type: 'number', minimum: 0, maximum: 1 },
          y: { type: 'number', minimum: 0, maximum: 1 },
        },
      }
    case 'rigNamespace':
      return {
        type: 'string',
        pattern: RIG_NAMESPACE_PATTERN_SOURCE,
        description:
          'Shared Rig export namespace: lowercase ASCII letters, digits and underscores, starting with a letter. Runtime validation uses the editor shared-rig name helper.',
      }
    default:
      throw new Error(`unknown shared schema def "${name}"`)
  }
}

/** Parent-local {min,max} box schema used by `scatter-parts` fields. */
function vec3BoxSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['min', 'max'],
    properties: {
      min: refSchema('vec3'),
      max: refSchema('vec3'),
    },
  }
}

/** `(radius, height)` point list schema used by the `lathe-profile` field. */
function latheProfilePointListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_LATHE_PROFILE_POINTS,
    maxItems: MAX_LATHE_PROFILE_POINTS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['radius', 'height'],
      properties: {
        radius: { type: 'number', minimum: 0 },
        height: { type: 'number' },
      },
    },
  }
}

/** `{x, y, z}` point list schema used by the `sweep-profile` path field. */
function sweepPathPointListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_SWEEP_PATH_POINTS,
    maxItems: MAX_SWEEP_PATH_POINTS,
    items: refSchema('vec3'),
  }
}

/** `{x, y}` point list schema used by the `sweep-profile` section field. */
function sweepSectionPointListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_SWEEP_SECTION_POINTS,
    maxItems: MAX_SWEEP_SECTION_POINTS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y'],
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
      },
    },
  }
}

/**
 * `{radial, axial}` normalized contour schema used by the
 * `create-shape` annular-sector field (VUB.3). Both coordinates stay in
 * the unit square so the existing radii and height bound the envelope.
 */
function annularContourPointListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_ANNULAR_CONTOUR_POINTS,
    maxItems: MAX_ANNULAR_CONTOUR_POINTS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['radial', 'axial'],
      properties: {
        radial: { type: 'number', minimum: 0, maximum: 1 },
        axial: { type: 'number', minimum: 0, maximum: 1 },
      },
    },
  }
}

/** Bounded face-selector schema used by the `recolor-faces` selector field. */
function faceSelectorSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      faceIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_FACE_SELECTOR_IDS,
        items: refSchema('referenceId'),
      },
      groupId: refSchema('referenceId'),
      partId: refSchema('referenceId'),
      includeDescendants: { type: 'boolean' },
      faceIndexRange: {
        type: 'object',
        additionalProperties: false,
        required: ['start'],
        properties: {
          start: { type: 'integer', minimum: 0, maximum: MAX_SAFE_INTEGER },
          end: { type: 'integer', minimum: 0, maximum: MAX_SAFE_INTEGER },
        },
      },
      orientation: {
        type: 'object',
        additionalProperties: false,
        required: ['axis', 'sign'],
        properties: {
          axis: { enum: [...EDIT_AXIS_VALUES] },
          sign: { enum: [...FACE_ORIENTATION_SIGN_VALUES] },
        },
      },
    },
  }
}

/** Bounded bulk part-scope schema used by the `bulk-edit-parts` scope field. */
function partScopeSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      partIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_BULK_EDIT_PARTS,
        items: refSchema('referenceId'),
      },
      groupId: refSchema('referenceId'),
      includeDescendants: { type: 'boolean' },
      nameFilter: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'value'],
        properties: {
          kind: { enum: [...BULK_NAME_FILTER_KINDS] },
          value: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_CLIP_NAME_LENGTH,
          },
        },
      },
    },
  }
}

/** `{offset, color}` stop list schema used by the `paint-gradient` field. */
function gradientStopListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_GRADIENT_STOPS,
    maxItems: MAX_GRADIENT_STOPS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['offset', 'color'],
      properties: {
        offset: { type: 'number', minimum: 0, maximum: 1 },
        color: refSchema('color'),
      },
    },
  }
}

/** Ordered shape list schema used by the `draw-face-shapes` shapes field (P01). */
function drawShapeListSchema(): Record<string, unknown> {
  const shapeProperties = (pointKind: 'imagePoint' | 'facePoint') => ({
    kind: { enum: [...DRAW_FACE_SHAPE_KIND_VALUES] },
    start: refSchema(pointKind),
    end: refSchema(pointKind),
    color: refSchema('color'),
  })
  return {
    type: 'array',
    minItems: 1,
    maxItems: MAX_DRAW_FACE_SHAPES,
    items: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'start', 'end', 'color'],
          description:
            'Image-space endpoints: nonnegative safe-integer texel indices inside the mapped texture. space defaults to and may be image.',
          properties: {
            ...shapeProperties('imagePoint'),
            space: { const: 'image' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'start', 'end', 'color', 'space'],
          description:
            'Face-space endpoints: finite coordinates in the inclusive 0..1 range, with space spelled "face".',
          properties: {
            ...shapeProperties('facePoint'),
            space: { const: 'face' },
          },
        },
      ],
    },
  }
}

/** Named placement list schema used by the `instance-group` placements field (I02). */
function instancePlacementListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 1,
    maxItems: MAX_INSTANCE_PLACEMENTS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'position'],
      properties: {
        id: refSchema('stableId'),
        position: refSchema('vec3'),
        rotation: refSchema('quaternion'),
        scale: refSchema('positiveScale'),
        name: refSchema('clipName'),
        materialOverrides: {
          type: 'object',
          additionalProperties: { type: 'string', minLength: 1 },
          description:
            'Per-instance named-material overrides (I07, linked placements only): source material id -> replacement material id, resolved after copying and on refresh.',
        },
      },
    },
  }
}

/** RGBA palette list schema used by the `paint-stripes` colors field. */
function colorListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_STRIPE_COLORS,
    maxItems: MAX_STRIPE_COLORS,
    items: refSchema('color'),
  }
}

/** Inclusive {min,max} numeric range schema used by `scatter-parts` fields. */
function uvPointSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['x', 'y'],
    properties: { x: { type: 'number' }, y: { type: 'number' } },
  }
}

function uvScaleSchema(): Record<string, unknown> {
  const factor = { type: 'number', exclusiveMinimum: 0, maximum: MAX_TRANSFORM_UV_SCALE }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['x', 'y'],
    properties: { x: factor, y: factor },
  }
}

function uvOffsetSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['x', 'y'],
    properties: { x: { type: 'integer' }, y: { type: 'integer' } },
  }
}

function skinRowListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 1,
    maxItems: MAX_SKIN_ROWS_PER_COMMAND,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['vertexId', 'influences'],
      properties: {
        vertexId: refSchema('referenceId'),
        influences: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SKIN_INFLUENCES_PER_ROW,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['bindingName', 'weight'],
            properties: {
              bindingName: { type: 'string', minLength: 1, maxLength: 120 },
              weight: { type: 'number', minimum: 0 },
            },
          },
        },
      },
    },
  }
}

function sheetRegionListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    maxItems: 64,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'x', 'y', 'width', 'height'],
      properties: {
        name: { $ref: '#/$defs/clipName' },
        x: { type: 'integer', minimum: 0 },
        y: { type: 'integer', minimum: 0 },
        width: { type: 'integer', minimum: 1 },
        height: { type: 'integer', minimum: 1 },
      },
    },
  }
}

function faceRefSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['partId', 'name'],
    properties: {
      partId: refSchema('referenceId'),
      name: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_STABLE_ID_LENGTH,
        pattern: '\\S',
        description:
          'Exact primitive face suffix on that part (for example front, side-0 or inner-side-0), resolved against the current mesh at command time. Suffixes are the builder face names after `${partId}-face-`; unknown or edited-away names reject with unknown-face.',
      },
    },
  }
}

function uvRectSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['x', 'y', 'width', 'height'],
    properties: {
      x: { type: 'integer', minimum: 0 },
      y: { type: 'integer', minimum: 0 },
      width: { type: 'integer', minimum: 1 },
      height: { type: 'integer', minimum: 1 },
    },
  }
}

function loftStationListSchema(): Record<string, unknown> {
  const point = {
    type: 'object',
    additionalProperties: false,
    required: ['x', 'y'],
    properties: { x: { type: 'number' }, y: { type: 'number' } },
  }
  const legacyStation = {
    type: 'object',
    additionalProperties: false,
    required: ['z', 'points'],
    properties: {
      z: { type: 'number' },
      points: {
        type: 'array',
        minItems: MIN_LOFT_POINTS,
        maxItems: MAX_LOFT_POINTS,
        items: point,
      },
    },
  }
  const sectionProperties: Record<string, unknown> = {
    shape: { type: 'string', enum: [...PARAMETRIC_SECTION_SHAPE_VALUES] },
    width: { type: 'number' },
    height: { type: 'number' },
    upperHeight: { type: 'number' },
    lowerHeight: { type: 'number' },
    offsetX: { type: 'number' },
    offsetY: { type: 'number' },
    rotationDegrees: { type: 'number' },
    exponent: { type: 'number' },
  }
  // Bézier control section: the cross-section fields only (no at, no nested handles).
  const controlSection = {
    type: 'object',
    additionalProperties: false,
    required: ['width'],
    properties: sectionProperties,
  }
  const parametricStation = {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'width'],
    properties: {
      at: { type: 'number' },
      ...sectionProperties,
      in: controlSection,
      out: controlSection,
    },
  }
  // S03 outline station (flat union: per-shape fields are runtime-enforced).
  const outlineStation = {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'shape'],
    properties: {
      at: { type: 'number' },
      shape: { type: 'string', enum: ['custom', 'rounded-rectangle'] },
      points: {
        type: 'array',
        minItems: MIN_LOFT_POINTS,
        maxItems: MAX_LOFT_POINTS,
        items: point,
      },
      width: { type: 'number' },
      height: { type: 'number' },
      cornerRadii: {
        type: 'array',
        minItems: CORNER_COUNT,
        maxItems: CORNER_COUNT,
        items: { type: 'number', minimum: 0 },
      },
      offsetX: { type: 'number' },
      offsetY: { type: 'number' },
      rotationDegrees: { type: 'number' },
    },
  }
  return {
    type: 'array',
    minItems: MIN_LOFT_STATIONS,
    maxItems: MAX_LOFT_STATIONS,
    items: { anyOf: [legacyStation, parametricStation, outlineStation] },
  }
}

function loftCapSchema(): Record<string, unknown> {
  return {
    anyOf: [
      { enum: ['flat', 'open'] },
      {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'depth', 'steps'],
        properties: {
          type: { const: 'round' },
          depth: { type: 'number', exclusiveMinimum: 0 },
          steps: { type: 'integer', minimum: MIN_ROUND_CAP_STEPS, maximum: MAX_ROUND_CAP_STEPS },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'depth'],
        properties: {
          type: { const: 'point' },
          depth: { type: 'number', exclusiveMinimum: 0 },
        },
      },
    ],
  }
}

function loftSubdivisionsSchema(): Record<string, unknown> {
  return {
    anyOf: [
      { type: 'integer', minimum: 1 },
      {
        type: 'array',
        minItems: 1,
        items: { type: 'integer', minimum: 1 },
      },
    ],
  }
}

function meshVertexListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 3,
    maxItems: MAX_MESH_VERTICES,
    items: {
      type: 'array',
      minItems: 3,
      maxItems: 3,
      items: { type: 'number', minimum: -MAX_MESH_COORDINATE, maximum: MAX_MESH_COORDINATE },
    },
  }
}

function surfaceControlGridSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_SURFACE_CONTROL_AXIS,
    maxItems: MAX_SURFACE_CONTROL_AXIS,
    items: {
      type: 'array',
      minItems: MIN_SURFACE_CONTROL_AXIS,
      maxItems: MAX_SURFACE_CONTROL_AXIS,
      items: {
        type: 'array',
        minItems: 3,
        maxItems: 3,
        items: { type: 'number', minimum: -MAX_SURFACE_COORDINATE, maximum: MAX_SURFACE_COORDINATE },
      },
    },
  }
}

function cameraKeySchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['frame', 'eye', 'rotation', 'focus'],
    properties: {
      frame: { type: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
      eye: refSchema('vec3'),
      rotation: refSchema('poseRotation'),
      focus: { type: 'number', minimum: 0 },
      fovDegrees: { type: 'number', minimum: 0, maximum: 180 },
      orthoHeight: { type: 'number', minimum: 0 },
      shift: {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y'],
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
        },
      },
      hold: { type: 'number', minimum: 0 },
      easing: { type: 'string', enum: ['linear', 'eased'] },
    },
  }
}

function cameraKeyListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 1,
    maxItems: MAX_CAMERA_KEYS_PER_COMMAND,
    items: cameraKeySchema(),
  }
}

/** Typed property-lane value: boolean (stepped), finite number (scalar), string (enum) or linear RGB triple. */
function propertyValueSchema(): Record<string, unknown> {
  return {
    oneOf: [
      { type: 'boolean' },
      { type: 'number' },
      { type: 'string', minLength: 1 },
      {
        type: 'array',
        minItems: 3,
        maxItems: 3,
        items: { type: 'number' },
      },
    ],
  }
}

function propertyKeySchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['frame', 'value'],
    properties: {
      frame: { type: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
      value: propertyValueSchema(),
      easing: { type: 'string', enum: ['linear', 'eased'] },
    },
  }
}

function propertyKeyListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 1,
    maxItems: 1024,
    items: propertyKeySchema(),
  }
}

function meshFaceListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 1,
    maxItems: MAX_MESH_FACES,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['indices'],
      properties: {
        indices: {
          type: 'array',
          minItems: MIN_MESH_FACE_INDICES,
          maxItems: MAX_MESH_FACE_INDICES,
          items: { type: 'integer', minimum: 0 },
        },
        baseColor: refSchema('color'),
        smoothShading: { type: 'boolean' },
        materialId: refSchema('referenceId'),
        mapping: {
          type: 'object',
          additionalProperties: false,
          required: ['textureId', 'slot', 'uvs'],
          properties: {
            textureId: refSchema('referenceId'),
            slot: { type: 'integer', minimum: 0 },
            uvs: {
              type: 'array',
              minItems: MIN_MESH_FACE_INDICES,
              maxItems: MAX_MESH_FACE_INDICES,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['u', 'v'],
                properties: {
                  u: { type: 'number' },
                  v: { type: 'number' },
                },
              },
            },
          },
        },
      },
    },
  }
}

function partDimensionsSchema(): Record<string, unknown> {
  const length = { type: 'number', exclusiveMinimum: 0 }
  return {
    type: 'object',
    additionalProperties: false,
    anyOf: [{ required: ['x'] }, { required: ['y'] }, { required: ['z'] }],
    properties: { x: length, y: length, z: length },
  }
}

function scalarRangeSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['min', 'max'],
    properties: {
      min: { type: 'number' },
      max: { type: 'number' },
    },
  }
}

/** Positive transverse scale pair schema used by `taper-part` profile knots. */
function taperScalePairSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 2,
    maxItems: 2,
    items: { type: 'number', exclusiveMinimum: 0 },
  }
}

/** `{t, scale, in?, out?}` knot list schema used by the `taper-part` profile. */
function taperProfileListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: MIN_TAPER_PROFILE_KNOTS,
    maxItems: MAX_TAPER_PROFILE_KNOTS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['t', 'scale'],
      properties: {
        t: { type: 'number', minimum: 0, maximum: 1 },
        scale: taperScalePairSchema(),
        in: taperScalePairSchema(),
        out: taperScalePairSchema(),
      },
    },
  }
}

/** Shared falloff region schema used by the `taper-part` profile form. */
function taperRegionSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['axis', 'min', 'max'],
    properties: {
      axis: { type: 'string', enum: [...EDIT_AXIS_VALUES] },
      min: { type: 'number' },
      max: { type: 'number' },
      falloff: { type: 'number', minimum: 0 },
    },
  }
}

/** sRGB byte-triple schema shared by the fog record fields. */
function fogTintSchema(): Record<string, unknown> {
  return {
    type: 'array', minItems: 3, maxItems: 3,
    items: { type: 'integer', minimum: 0, maximum: 255 },
  }
}

/**
 * Ordered-fog record schema (R06, formatVersion 39). Structural only:
 * the far >= clear coupling is enforced by the runtime validators.
 */
function orderedFogSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      density: { type: 'number', minimum: 0, maximum: 4 },
      heightDensity: { type: 'number', minimum: 0, maximum: 4 },
      clearDistance: { type: 'number', minimum: 0, maximum: 1000000 },
      farDistance: { type: 'number', minimum: 0, maximum: 1000000 },
      skyDistance: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
      levels: { type: 'integer', minimum: 2, maximum: 32 },
      orderedStrength: { type: 'number', minimum: 0, maximum: 1 },
      cellPx: { type: 'number', minimum: 1, maximum: 16 },
      worldCellSize: { type: 'number', exclusiveMinimum: 0, maximum: 10 },
      anchor: { enum: ['screen', 'world'] },
      tint: fogTintSchema(),
      scattering: { type: 'number', minimum: 0, maximum: 4 },
      referenceHeight: { type: 'number', minimum: -1000000, maximum: 1000000 },
      heightScale: { type: 'number', exclusiveMinimum: 0, maximum: 1000 },
      driftX: { type: 'number', minimum: -100, maximum: 100 },
      driftY: { type: 'number', minimum: -100, maximum: 100 },
      alphaPolicy: { enum: ['preserve', 'coverage'] },
      backgroundPolicy: { enum: ['clear', 'sky'] },
    },
  }
}

/** One local-fog volume schema (R07, formatVersion 40). Structural only:
 *  the kind/geometry coupling is enforced by the runtime validators. */
function localFogVolumeSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'kind'],
    properties: {
      id: { type: 'string', minLength: 1 },
      kind: { enum: ['box', 'sphere', 'cone'] },
      enabled: { type: 'boolean' },
      density: { type: 'number', minimum: 0, maximum: 4 },
      softness: { type: 'number', minimum: 0, maximum: 1 },
      tint: fogTintSchema(),
      scattering: { type: 'number', minimum: 0, maximum: 4 },
      noiseScale: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
      noiseAmount: { type: 'number', minimum: 0, maximum: 1 },
      driftX: { type: 'number', minimum: -100, maximum: 100 },
      driftY: { type: 'number', minimum: -100, maximum: 100 },
      driftZ: { type: 'number', minimum: -100, maximum: 100 },
      center: refSchema('vec3'),
      halfExtents: refSchema('positiveScale'),
      rotation: refSchema('quaternion'),
      radius: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
      apex: refSchema('vec3'),
      direction: refSchema('vec3'),
      outerAngleDegrees: {
        type: 'number', minimum: 0, exclusiveMaximum: 90,
      },
      range: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
      lightId: {
        oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
      },
    },
  }
}

/** Local-fog config schema (R07, formatVersion 40). */
function localFogVolumesSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      volumes: {
        type: 'array', minItems: 1, maxItems: 4,
        items: localFogVolumeSchema(),
      },
      maxSamplesPerRay: { type: 'integer', minimum: 0, maximum: 8 },
      tier: { enum: ['marched', 'analytic'] },
      levels: { type: 'integer', minimum: 2, maximum: 32 },
      orderedStrength: { type: 'number', minimum: 0, maximum: 1 },
    },
  }
}

/**
 * Cinematic tone record schema (R05 wiring, formatVersion 37). All
 * fields optional; structural domains only.
 */
function cinematicToneSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      blackPoint: { type: 'number', minimum: 0, maximum: 0.999 },
      shadowFloor: { type: 'number', minimum: 0, maximum: 1 },
      exposure: { type: 'number', minimum: 0, maximum: 32 },
      shoulder: { type: 'number', minimum: 0, maximum: 1 },
      bands: { type: 'integer', minimum: 2, maximum: 32 },
      strength: { type: 'number', minimum: 0, maximum: 1 },
      cellPx: { type: 'number', minimum: 1, maximum: 16 },
      restCellSize: { type: 'number', exclusiveMinimum: 0, maximum: 10 },
      anchor: { enum: ['rest', 'screen'] },
      localCoupling: { enum: ['independent', 'legacy'] },
    },
  }
}

/**
 * One seeded-particle emitter schema (R10 wiring, formatVersion 41).
 * Structural only: unique ids, the 1..32 emitter count coupling and the
 * velocity/acceleration component bounds ([-1000, 1000]) are enforced by
 * the runtime validators, exactly like `pointLights`.
 */
function seededParticleEmitterSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: {
      id: { type: 'string', minLength: 1 },
      preset: { enum: ['dust', 'exhaust', 'haze'] },
      enabled: { type: 'boolean' },
      parentId: {
        oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
      },
      position: refSchema('vec3'),
      rotation: refSchema('quaternion'),
      shape: { enum: ['point', 'sphere', 'box'] },
      radius: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
      halfExtents: refSchema('positiveScale'),
      spawnRate: { type: 'number', minimum: 0, maximum: 256 },
      lifetimeSeconds: { type: 'number', minimum: 0, maximum: 30 },
      lifetimeJitter: { type: 'number', minimum: 0, maximum: 0.9 },
      velocity: refSchema('vec3'),
      velocityJitter: { type: 'number', minimum: 0, maximum: 100 },
      drag: { type: 'number', minimum: 0, maximum: 20 },
      acceleration: refSchema('vec3'),
      wobbleAmplitude: { type: 'number', minimum: 0, maximum: 10 },
      wobbleFrequency: { type: 'number', minimum: 0, maximum: 20 },
      startSize: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
      endSize: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
      sizeJitter: { type: 'number', minimum: 0, maximum: 1 },
      peakAlpha: { type: 'number', minimum: 0, maximum: 1 },
      alphaFadeIn: { type: 'number', minimum: 0, maximum: 0.9 },
      alphaFadeOut: { type: 'number', minimum: 0, maximum: 0.9 },
      tint: fogTintSchema(),
      emissiveIntensity: { type: 'number', minimum: 0, maximum: 8 },
      softDistance: { type: 'number', minimum: 0, maximum: 10 },
      nearFadeDistance: { type: 'number', minimum: 0, maximum: 100 },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295 },
      startTimeSeconds: { type: 'number', minimum: -1000000, maximum: 1000000 },
    },
  }
}

/** Seeded-particles config schema (R10 wiring, formatVersion 41). */
function seededParticlesSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      emitters: {
        type: 'array', minItems: 1, maxItems: 32,
        items: seededParticleEmitterSchema(),
      },
      maxLiveParticles: { type: 'integer', minimum: 0, maximum: 1024 },
      levels: { type: 'integer', minimum: 2, maximum: 32 },
      orderedStrength: { type: 'number', minimum: 0, maximum: 1 },
    },
  }
}

/** Complete contact-AO record schema (R09, formatVersion 42). */
function contactAOSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      screenEnabled: { type: 'boolean' },
      contactEnabled: { type: 'boolean' },
      bakeEnabled: { type: 'boolean' },
      radiusMeters: { type: 'number', exclusiveMinimum: 0, maximum: 5 },
      contactRadiusMeters: { type: 'number', exclusiveMinimum: 0, maximum: 2 },
      aoStrength: { type: 'number', minimum: 0, maximum: 1 },
      ambientStrength: { type: 'number', minimum: 0, maximum: 1 },
      creviceStrength: { type: 'number', minimum: 0, maximum: 1 },
      contactStrength: { type: 'number', minimum: 0, maximum: 1 },
      horizonBias: { type: 'number', minimum: 0, maximum: 0.9 },
      contactSoftness: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
      edgeToleranceMeters: { type: 'number', minimum: 0, maximum: 2 },
      edgeSlopeAllowance: { type: 'number', minimum: 0, maximum: 20 },
      directionCount: { type: 'integer', minimum: 4, maximum: 16 },
      stepsPerDirection: { type: 'integer', minimum: 1, maximum: 8 },
      resolutionScale: { type: 'number', minimum: 0.1, maximum: 1 },
    },
  }
}

/** Bounded distinct lane-id list schema used by `remap-clip-time` fields. */
function timeRemapLaneIdListSchema(): Record<string, unknown> {
  return {
    type: 'array',
    minItems: 1,
    maxItems: MAX_TIME_REMAP_LANE_IDS,
    uniqueItems: true,
    items: refSchema('referenceId'),
  }
}

/**
 * `remap-clip-time` operation schema (M04 phase 2): one flat object whose
 * legal field set depends on `kind`; per-kind presence/positivity rules
 * are runtime rules (`invalid-time-remap`) the schema cannot express.
 */
function timeRemapOperationSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['kind'],
    properties: {
      kind: { enum: [...TIME_REMAP_OPERATION_KIND_VALUES] },
      startFrame: { type: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
      endFrameExclusive: { type: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
      durationFrames: { type: 'integer', minimum: 1, maximum: MAX_FRAME },
      atFrame: { type: 'integer', minimum: MIN_KEY_FRAME, maximum: MAX_FRAME },
      targetFps: { enum: [...TIME_REMAP_FPS_VALUES] },
    },
  }
}

/** `remap-clip-time` scope schema: `{kind:"all"}` or a selected lane set. */
function timeRemapScopeSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['kind'],
    properties: {
      kind: { enum: [...TIME_REMAP_SCOPE_KIND_VALUES] },
      laneIds: timeRemapLaneIdListSchema(),
    },
  }
}

/** The published JSON Schema fragment for one declared field. */
function fieldSchema(field: EditFieldDeclaration): Record<string, unknown> {
  const refDef = REF_KIND_TO_DEF[field.kind]
  let schema: Record<string, unknown>
  if (refDef) {
    schema = refSchema(refDef)
  } else {
    switch (field.kind) {
      case 'enum':
        schema = { enum: [...(field.values ?? [])] }
        break
      case 'const':
        schema = { const: field.constValue }
        break
      case 'number':
      case 'integer':
        schema = { type: field.kind }
        if (field.minimum !== undefined) schema.minimum = field.minimum
        if (field.maximum !== undefined) schema.maximum = field.maximum
        break
      case 'boolean':
        schema = { type: 'boolean' }
        break
      case 'latheProfilePointList':
        schema = latheProfilePointListSchema()
        break
      case 'sweepPathPointList':
        schema = sweepPathPointListSchema()
        break
      case 'sweepSectionPointList':
        schema = sweepSectionPointListSchema()
        break
      case 'annularContourPointList':
        schema = annularContourPointListSchema()
        break
      case 'cameraShift':
        schema = {
          type: 'object',
          additionalProperties: false,
          required: ['x', 'y'],
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
          },
        }
        break
      case 'cameraKeyList':
        schema = cameraKeyListSchema()
        break
      case 'propertyValue':
        schema = propertyValueSchema()
        break
      case 'propertyKeyList':
        schema = propertyKeyListSchema()
        break
      case 'vec3Box':
        schema = vec3BoxSchema()
        break
      case 'vec3BoxList':
        schema = {
          type: 'array',
          maxItems: MAX_SCATTER_EXCLUSIONS_PER_COMMAND,
          items: vec3BoxSchema(),
        }
        break
      case 'scalarRange':
        schema = scalarRangeSchema()
        break
      case 'taperProfileList':
        schema = taperProfileListSchema()
        break
      case 'taperRegion':
        schema = taperRegionSchema()
        break
      case 'repeatNodeIds':
        schema = {
          type: 'array', minItems: 1, maxItems: 32, uniqueItems: true,
          items: refSchema('referenceId'),
        }
        break
      case 'paletteSelector': {
        const properties = faceSelectorSchema().properties as Record<string, unknown>
        schema = {
          type: 'object', additionalProperties: false, required: ['partId'],
          properties: { partId: properties.partId, faceIndexRange: properties.faceIndexRange },
        }
        break
      }
      case 'paletteMappingList':
        schema = {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['from', 'to'],
            properties: {
              from: { $ref: '#/$defs/color' },
              to: { $ref: '#/$defs/color' },
            },
          },
        }
        break
      case 'faceSelector':
        schema = faceSelectorSchema()
        break
      case 'partScope':
        schema = partScopeSchema()
        break
      case 'gradientStopList':
        schema = gradientStopListSchema()
        break
      case 'drawShapeList':
        schema = drawShapeListSchema()
        break
      case 'instancePlacementList':
        schema = instancePlacementListSchema()
        break
      case 'faceIdList':
        schema = {
          type: 'array',
          minItems: 1,
          maxItems: MAX_DISTRIBUTE_FACES,
          items: refSchema('referenceId'),
        }
        break
      case 'colorList':
        schema = colorListSchema()
        break
      case 'nullableReferenceId':
        schema = {
          oneOf: [refSchema('referenceId'), { type: 'null' }],
        }
        break
      case 'nullableExtrasRecord':
        schema = {
          oneOf: [refSchema('extrasRecord'), { type: 'null' }],
        }
        break
      case 'nullableBoolean':
        schema = { oneOf: [{ type: 'boolean' }, { type: 'null' }] }
        break
      case 'nullableLinearTriple':
        schema = {
          oneOf: [
            {
              type: 'array',
              minItems: 3,
              maxItems: 3,
              items: { type: 'number', minimum: 0, maximum: 1 },
            },
            { type: 'null' },
          ],
        }
        break
      case 'nullableAlphaMode':
        schema = {
          oneOf: [{ enum: ['OPAQUE', 'MASK', 'BLEND'] }, { type: 'null' }],
        }
        break
      case 'nullableAlphaCutoff':
        schema = {
          oneOf: [{ type: 'number', minimum: 0 }, { type: 'null' }],
        }
        break
      case 'nullableUnitScalar':
        schema = {
          oneOf: [
            { type: 'number', minimum: 0, maximum: 1 },
            { type: 'null' },
          ],
        }
        break
      case 'nullableEmissiveStrength':
        schema = {
          oneOf: [
            { type: 'number', minimum: 0, maximum: 32 },
            { type: 'null' },
          ],
        }
        break
      case 'nullableAmbientLight':
        schema = {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['color', 'intensity'],
              properties: {
                color: {
                  type: 'array', minItems: 3, maxItems: 3,
                  items: { type: 'integer', minimum: 0, maximum: 255 },
                },
                intensity: { type: 'number', minimum: 0 },
              },
            },
            { type: 'null' },
          ],
        }
        break
      case 'nullableDirectionalLight':
        schema = {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['color', 'intensity', 'direction'],
              properties: {
                color: {
                  type: 'array', minItems: 3, maxItems: 3,
                  items: { type: 'integer', minimum: 0, maximum: 255 },
                },
                intensity: { type: 'number', minimum: 0 },
                direction: refSchema('vec3'),
              },
            },
            { type: 'null' },
          ],
        }
        break
      case 'nullablePointLightList':
        schema = {
          oneOf: [
            {
              type: 'array',
              maxItems: 8,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'color', 'position', 'intensity', 'range'],
                properties: {
                  id: refSchema('stableId'),
                  color: {
                    type: 'array', minItems: 3, maxItems: 3,
                    items: { type: 'integer', minimum: 0, maximum: 255 },
                  },
                  position: refSchema('vec3'),
                  intensity: { type: 'number', minimum: 0 },
                  range: { type: 'number', exclusiveMinimum: 0 },
                },
              },
            },
            { type: 'null' },
          ],
        }
        break
      case 'nullableGrain':
        schema = {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['cellPx', 'strength', 'bands'],
              properties: {
                cellPx: { type: 'number', minimum: 1, maximum: 6 },
                strength: { type: 'number', minimum: 0, maximum: 1 },
                bands: { type: 'integer', minimum: 2, maximum: 16 },
              },
            },
            { type: 'null' },
          ],
        }
        break
      case 'nullableDirectionSpace':
        schema = {
          oneOf: [
            { enum: ['world', 'camera'] },
            { type: 'null' },
          ],
        }
        break
      case 'nullableOrderedFog':
        schema = { oneOf: [orderedFogSchema(), { type: 'null' }] }
        break
      case 'nullableLocalFogVolumes':
        schema = { oneOf: [localFogVolumesSchema(), { type: 'null' }] }
        break
      case 'nullableCinematicTone':
        schema = { oneOf: [cinematicToneSchema(), { type: 'null' }] }
        break
      case 'nullableSeededParticles':
        schema = { oneOf: [seededParticlesSchema(), { type: 'null' }] }
        break
      case 'nullableContactAO':
        schema = { oneOf: [contactAOSchema(), { type: 'null' }] }
        break
      case 'nullableBackground':
        schema = {
          oneOf: [
            { type: 'string', const: 'transparent' },
            {
              type: 'array',
              minItems: 3,
              maxItems: 3,
              items: { type: 'integer', minimum: 0, maximum: 255 },
            },
            { type: 'null' },
          ],
        }
        break
      case 'vertexIdPair':
        schema = {
          type: 'array',
          minItems: 2,
          maxItems: 2,
          items: refSchema('referenceId'),
        }
        break
      case 'referenceIdList':
        schema = {
          type: 'array',
          minItems: 1,
          items: refSchema('referenceId'),
        }
        break
      case 'vertexIdList':
        schema = {
          type: 'array',
          minItems: 1,
          maxItems: MAX_MOVE_VERTICES,
          items: refSchema('referenceId'),
        }
        break
      case 'bridgeLoopIdList':
        schema = {
          type: 'array',
          minItems: MIN_BRIDGE_LOOP,
          maxItems: MAX_BRIDGE_LOOP,
          items: refSchema('referenceId'),
        }
        break
      case 'alignPartIdList':
        schema = {
          type: 'array',
          minItems: 2,
          maxItems: MAX_ALIGN_PARTS,
          items: refSchema('referenceId'),
        }
        break
      case 'partDimensions':
        schema = partDimensionsSchema()
        break
      case 'cornerRadiusList':
        schema = {
          type: 'array',
          minItems: CORNER_COUNT,
          maxItems: CORNER_COUNT,
          items: { type: 'number', minimum: 0 },
        }
        break
      case 'cornerHeightList':
        schema = {
          type: 'array',
          minItems: CORNER_COUNT,
          maxItems: CORNER_COUNT,
          items: { type: 'number', exclusiveMinimum: 0 },
        }
        break
      case 'surfaceControlGrid':
        schema = surfaceControlGridSchema()
        break
      case 'assetOrigin':
        schema = {
          type: 'object',
          additionalProperties: false,
          required: ['position', 'label'],
          properties: {
            position: {
              type: 'array',
              items: { type: 'number' },
              minItems: 3,
              maxItems: 3,
              description:
                'Finite local-space origin point [x, y, z] in the root group local space.',
            },
            label: refSchema('clipName'),
          },
        }
        break
      case 'loftStationList':
        schema = loftStationListSchema()
        break
      case 'loftSubdivisions':
        schema = loftSubdivisionsSchema()
        break
      case 'loftCap':
        schema = loftCapSchema()
        break
      case 'meshVertexList':
        schema = meshVertexListSchema()
        break
      case 'meshFaceList':
        schema = meshFaceListSchema()
        break
      case 'projectFaceIdList':
        schema = {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PROJECT_FACES,
          items: refSchema('referenceId'),
        }
        break
      case 'uvRect':
        schema = uvRectSchema()
        break
      case 'faceRef':
        schema = faceRefSchema()
        break
      case 'uvPoint':
        schema = uvPointSchema()
        break
      case 'uvScale':
        schema = uvScaleSchema()
        break
      case 'uvOffset':
        schema = uvOffsetSchema()
        break
      case 'sheetRegionList':
        schema = sheetRegionListSchema()
        break
      case 'skinRowList':
        schema = skinRowListSchema()
        break
      case 'timeRemapOperation':
        schema = timeRemapOperationSchema()
        break
      case 'timeRemapScope':
        schema = timeRemapScopeSchema()
        break
      case 'timeRemapLaneIdList':
        schema = timeRemapLaneIdListSchema()
        break
      case 'jsonRecord':
        // Opaque nested record payload (cinematic route/constraint/rig
        // records): the schema bounds only the envelope (a JSON object);
        // full record semantics run through the editor validators at
        // apply time (see EDIT_BATCH_RUNTIME_ONLY_RULES).
        schema = { type: 'object', additionalProperties: true }
        break
      default:
        throw new Error(`unsupported field kind "${field.kind}"`)
    }
  }
  if (field.description !== undefined) {
    schema.description = field.description
  }
  return schema
}

function buildCommandSchema(
  declaration: EditCommandDeclaration,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const field of declaration.fields) {
    properties[field.name] = fieldSchema(field)
  }
  const schema: Record<string, unknown> = {
    type: 'object',
    additionalProperties: false,
    required: declaration.fields
      .filter((field) => field.required)
      .map((field) => field.name),
    properties,
  }
  if (declaration.atLeastOneOf) {
    schema.anyOf = declaration.atLeastOneOf.map((group) => ({
      required: [...group],
    }))
  }
  if (declaration.description !== undefined) {
    schema.description = declaration.description
  }
  return schema
}

function buildVariantCommandSchema(
  declaration: EditCommandDeclaration,
): Record<string, unknown> {
  const variants = (declaration.variants ?? []).map((variant) => {
    const properties: Record<string, unknown> = {}
    for (const field of declaration.fields) {
      if (field.name === 'start' || field.name === 'end') {
        properties[field.name] = refSchema(variant.pointKind)
      } else if (field.name === 'space') {
        properties[field.name] = { const: variant.spaceConst }
      } else {
        properties[field.name] = fieldSchema(field)
      }
    }
    const required = declaration.fields
      .filter((field) => field.required)
      .map((field) => field.name)
    if (variant.spaceRequired) {
      required.push('space')
    }
    const schema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required,
      description: variant.description,
      properties,
    }
    if (declaration.atLeastOneOf) {
      schema.anyOf = declaration.atLeastOneOf.map((group) => ({
        required: [...group],
      }))
    }
    return schema
  })
  return { oneOf: variants }
}

function buildCommandEntrySchema(
  declaration: EditCommandDeclaration,
): Record<string, unknown> {
  return declaration.variants
    ? buildVariantCommandSchema(declaration)
    : buildCommandSchema(declaration)
}

/** Collect shared `$defs` names referenced anywhere in a schema fragment. */
function collectReferencedDefs(
  value: unknown,
  found: Set<string>,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectReferencedDefs(entry, found)
    return
  }
  if (typeof value !== 'object' || value === null) return
  for (const [key, entry] of Object.entries(value)) {
    if (
      key === '$ref' &&
      typeof entry === 'string' &&
      entry.startsWith('#/$defs/')
    ) {
      found.add(entry.slice('#/$defs/'.length))
    } else {
      collectReferencedDefs(entry, found)
    }
  }
}

/**
 * Build the deterministic generated MCP `apply_edits` schema: the batch
 * envelope plus one `$defs` entry per command (all 148) and the shared defs
 * they reference. This is the full published `apply_edits.inputSchema`; the
 * generator writes it as the standalone artifact and splices it into the
 * published catalog in
 * `src-tauri/crates/modler-mcp/schema/scene-tools.schema.json`, which the
 * sidecar embeds for tool discovery.
 */
export function buildGeneratedApplyEditsSchema(): Record<string, unknown> {
  const commandDefs: Record<string, Record<string, unknown>> = {}
  for (const declaration of EDIT_COMMAND_DECLARATIONS) {
    commandDefs[declaration.schemaName] = buildCommandEntrySchema(declaration)
  }

  const referenced = new Set<string>()
  for (const schema of Object.values(commandDefs)) {
    collectReferencedDefs(schema, referenced)
  }
  const defs: Record<string, unknown> = {}
  for (const name of SHARED_SCHEMA_DEF_NAMES) {
    if (referenced.has(name)) {
      defs[name] = sharedDefSchema(name)
    }
  }
  for (const declaration of EDIT_COMMAND_DECLARATIONS) {
    defs[declaration.schemaName] = commandDefs[declaration.schemaName]
  }

  const envelope = EDIT_BATCH_ENVELOPE_DECLARATION
  return {
    generatedFrom: 'src/scripting/editBatchDeclarations.ts',
    commands: EDIT_COMMAND_DECLARATIONS.map((decl) => decl.type),
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://lowpoly-modler.local/schema/apply-edits.json',
      title: 'EditBatchRequest',
      description:
        'The canonical versioned edit batch consumed by src/scripting/editDsl.ts. Exactly one of `commands` (legacy single batch) or `chunks` (bounded multi-chunk transaction) must be present; one transaction commits as one revision and one undo step. Unknown fields are intentionally accepted by the native MCP layer and forwarded so the editor validator can reject them with issue paths.',
      type: 'object',
      additionalProperties: false,
      required: [...envelope.required],
      oneOf: [
        { required: ['commands'], not: { required: ['chunks'] } },
        { required: ['chunks'], not: { required: ['commands'] } },
      ],
      properties: {
        dslVersion: { type: 'integer', const: envelope.dslVersion },
        baseRevision: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_SAFE_INTEGER,
        },
        label: {
          type: 'string',
          minLength: 1,
          maxLength: envelope.maxLabelLength,
          pattern: '\\S',
        },
        includeCompactResult: {
          type: 'boolean',
          description:
            'Opt-in compact result: when true, a successful batch also returns a compact block with the new revision, bounded created/removed id references, exact added/removed counts, the signed face delta and the new scene totals counted from the applied before/after diff. Omitted or false keeps the legacy result shape unchanged; a rejected batch never carries compact counts.',
        },
        previewDigest: {
          type: 'string',
          pattern: '^[0-9a-f]{64}$',
          description:
            'Optional preview digest (V08): SHA-256 hex over generation, base revision and the ordered validated commands (label and result verbosity excluded), as returned by a previewBatch render. When present, the digest is recomputed before commit and a mismatch rejects digest-mismatch without applying; it grants no authority beyond the ordinary commit checks. Omitted keeps the legacy commit path.',
        },
        commands: {
          type: 'array',
          minItems: envelope.minCommands,
          maxItems: envelope.maxCommands,
          items: {
            oneOf: EDIT_COMMAND_DECLARATIONS.map((decl) =>
              refSchema(decl.schemaName),
            ),
          },
          description:
            'Legacy single-batch commands, 1 to 64. Mutually exclusive with `chunks`.',
        },
        chunks: {
          type: 'array',
          minItems: envelope.minChunks,
          maxItems: envelope.maxChunks,
          description:
            'Ordered transaction chunks sharing one baseRevision, working document and aggregate expansion/modifier budgets. Every chunk keeps the legacy 1-to-64 command bound, and generated ids stay unique across chunks. Mutually exclusive with `commands`.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['commands'],
            properties: {
              commands: {
                type: 'array',
                minItems: envelope.minCommands,
                maxItems: envelope.maxCommands,
                items: {
                  oneOf: EDIT_COMMAND_DECLARATIONS.map((decl) =>
                    refSchema(decl.schemaName),
                  ),
                },
                description:
                  'Commands of this chunk, 1 to 64, planned in order on the transaction-wide working document.',
              },
            },
          },
        },
      },
      $defs: defs,
    },
  }
}

/**
 * Backwards-compatible alias from the lowpoly-modler-7iz.7 slice builder.
 * The generated output now spans the full batch.
 */
export const buildGeneratedApplyEditsSlice = buildGeneratedApplyEditsSchema
