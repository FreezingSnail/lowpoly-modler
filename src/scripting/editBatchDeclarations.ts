/**
 * Shared declarations for the versioned edit-batch wire contract.
 *
 * This module is the single source for the batch-envelope limits and the
 * command-field metadata of all 23 commands (migrated in
 * lowpoly-modler-7iz.7 for the representative slice and completed in
 * lowpoly-modler-7iz.8; group pivots, shared rigs and loop closure added
 * in lowpoly-modler-kbu.7). `src/scripting/editDsl.ts` consumes these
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

/** Maximum number of commands in one batch. */
export const MAX_BATCH_COMMANDS = 64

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

/** Inclusive frame bounds: key frames are nonnegative, clip ends positive. */
export const MIN_KEY_FRAME = 0
export const MIN_END_FRAME = 1
export const MAX_FRAME = Number.MAX_SAFE_INTEGER

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER

/** Field schema kinds shared by runtime metadata and JSON Schema output. */
export type EditFieldSchemaKind =
  | 'stableId'
  | 'referenceId'
  | 'clipName'
  | 'vec3'
  | 'positiveScale'
  | 'quaternion'
  | 'poseRotation'
  | 'color'
  | 'imagePoint'
  | 'facePoint'
  | 'rigNamespace'
  | 'enum'
  | 'const'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'nullableReferenceId'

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
  fields: ['dslVersion', 'baseRevision', 'label', 'commands'] as const,
  required: ['dslVersion', 'baseRevision', 'commands'] as const,
  dslVersion: EDIT_DSL_VERSION,
  minCommands: 1,
  maxCommands: MAX_BATCH_COMMANDS,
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
    { name: 'faceId', required: true, kind: 'referenceId' },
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

/** `fill-face`: stable face id and a solid RGBA colour. */
export const FILL_FACE_DECLARATION: EditCommandDeclaration = {
  type: 'fill-face',
  schemaName: 'fillFace',
  fields: [
    { name: 'type', required: true, kind: 'const', constValue: 'fill-face' },
    { name: 'faceId', required: true, kind: 'stableId' },
    { name: 'color', required: true, kind: 'color' },
  ],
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
  atLeastOneOf: [['name'], ['endFrame'], ['loop']],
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

/** `make-face-paintable`: allocates the shared atlas slot for a face. */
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
    { name: 'faceId', required: true, kind: 'referenceId' },
  ],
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

/**
 * All 23 command declarations in published `oneOf` order (the order the
 * advertised catalog has always used, with the lowpoly-modler-kbu.7
 * commands appended). The generator emits `$defs` and the
 * command `oneOf` in exactly this order.
 */
export const EDIT_COMMAND_DECLARATIONS: readonly EditCommandDeclaration[] = [
  ADD_PART_DECLARATION,
  TRANSFORM_PART_DECLARATION,
  CREATE_GROUP_DECLARATION,
  REPARENT_NODE_DECLARATION,
  TRANSFORM_GROUP_DECLARATION,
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
  MAKE_FACE_PAINTABLE_DECLARATION,
  DRAW_FACE_SHAPE_DECLARATION,
  SET_GROUP_PIVOT_DECLARATION,
  CAPTURE_SHARED_RIG_DECLARATION,
  CLEAR_SHARED_RIG_DECLARATION,
  CLOSE_LOOP_DECLARATION,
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
    rule: 'Exact-record checks: vec3/quaternion/point fields reject extra keys, and every numeric component must be finite (JSON Schema `number` cannot express finiteness).',
  },
  {
    command: 'add-part',
    rule: 'parentGroupId, when non-null, must name an existing group in the working document; primitive must be a known PRIMITIVE_KINDS value; segments, when present, must be 8, 16 or 32 and pairs only with cylinder/tube/sphere (invalid-segments); smoothShading, when present, must be a boolean and pairs only with cylinder/tube/sphere (invalid-smooth-shading) — the schema cannot express either pairing.',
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
    rule: 'nodeId and non-null parentGroupId must exist, the parent must be a group, and the move must not create a cycle; world placement is preserved.',
  },
  {
    command: 'transform-group',
    rule: 'groupId must name an existing group; locked descendants reject with part-locked.',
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
    command: 'duplicate-part',
    rule: 'partId must exist and newPartId must be unused across parts and groups; reading a locked source is allowed because the copy gets fresh ids.',
  },
  {
    command: 'fill-face',
    rule: 'faceId must name an existing face; locked owning parts reject with part-locked.',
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
    command: 'make-face-paintable',
    rule: 'faceId must name an existing face; locked owning parts reject with part-locked.',
  },
  {
    command: 'draw-face-shape',
    rule: 'faceId must name an existing paintable face; filled shapes clip to the face UV coverage and paint window at apply time; locked owning parts reject with part-locked.',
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
    command: 'close-loop',
    rule: 'clipId must name an existing clip (unknown-clip) whose working-document loop flag is enabled (clip-not-looping), so an earlier update-clip in the batch counts; already-closed and empty looping clips are no-ops.',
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
      case 'nullableReferenceId':
        schema = {
          oneOf: [refSchema('referenceId'), { type: 'null' }],
        }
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
    return {
      type: 'object',
      additionalProperties: false,
      required,
      description: variant.description,
      properties,
    }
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
 * envelope plus one `$defs` entry per command (all 23) and the shared defs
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
        'The canonical versioned edit batch consumed by src/scripting/editDsl.ts. Unknown fields are intentionally accepted by the native MCP layer and forwarded so the editor validator can reject them with issue paths.',
      type: 'object',
      additionalProperties: false,
      required: [...envelope.required],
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
        commands: {
          type: 'array',
          minItems: envelope.minCommands,
          maxItems: envelope.maxCommands,
          items: {
            oneOf: EDIT_COMMAND_DECLARATIONS.map((decl) =>
              refSchema(decl.schemaName),
            ),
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
