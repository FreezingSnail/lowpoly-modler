/**
 * Shared declarations for the versioned edit-batch wire contract.
 *
 * This module is the single source for the batch-envelope limits and the
 * command-field metadata of the representative slice migrated for
 * lowpoly-modler-7iz.7 (`resize-part`, `transform-part` and the variant
 * command `draw-face-shape`). `src/scripting/editDsl.ts` consumes these
 * declarations for runtime shape validation, and
 * `scripts/generate-edit-batch-schema.mjs` consumes
 * {@link buildGeneratedApplyEditsSlice} to emit the deterministic checked-in
 * MCP schema slice embedded by the Rust sidecar. Purpose-specific parsing
 * (vectors, colours, frames, document checks) stays in `editDsl.ts` and its
 * callers so published issue codes and ordering are preserved.
 *
 * The module is intentionally dependency-free so the generator can transpile
 * and evaluate it without a build step. To migrate another command (the
 * lowpoly-modler-7iz.8 follow-up), add its declaration to
 * {@link SLICE_COMMAND_DECLARATIONS} or {@link SLICE_VARIANT_COMMAND_DECLARATIONS}
 * and wire the matching validator in `editDsl.ts` to the same field metadata.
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
  /** Allowed values for `enum` fields. */
  readonly values?: readonly string[]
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

/** Structural metadata for one command in the generated slice. */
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

/** Commands migrated to shared declarations in this slice, in schema order. */
export const SLICE_COMMAND_DECLARATIONS: readonly EditCommandDeclaration[] = [
  RESIZE_PART_DECLARATION,
  TRANSFORM_PART_DECLARATION,
  DRAW_FACE_SHAPE_DECLARATION,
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
 * Build the deterministic generated MCP `apply_edits` schema slice: the
 * batch envelope plus one `$defs` entry per migrated command and the shared
 * defs those commands reference. The output mirrors the corresponding slice
 * of the published catalog in
 * `src-tauri/crates/modler-mcp/schema/scene-tools.schema.json`, which the
 * sidecar embeds for tool discovery.
 */
export function buildGeneratedApplyEditsSlice(): Record<string, unknown> {
  const commandDefs: Record<string, Record<string, unknown>> = {}
  for (const declaration of SLICE_COMMAND_DECLARATIONS) {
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
  for (const declaration of SLICE_COMMAND_DECLARATIONS) {
    defs[declaration.schemaName] = commandDefs[declaration.schemaName]
  }

  const envelope = EDIT_BATCH_ENVELOPE_DECLARATION
  return {
    generatedFrom: 'src/scripting/editBatchDeclarations.ts',
    sliceCommands: SLICE_COMMAND_DECLARATIONS.map((decl) => decl.type),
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
            oneOf: SLICE_COMMAND_DECLARATIONS.map((decl) =>
              refSchema(decl.schemaName),
            ),
          },
        },
      },
      $defs: defs,
    },
  }
}
