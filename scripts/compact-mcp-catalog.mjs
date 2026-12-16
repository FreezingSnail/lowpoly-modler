/**
 * Compact MCP tool catalog source (lowpoly-modler-dtw.3).
 *
 * Built deterministically from the full scene-tools catalog so every compact
 * tool keeps the same name, order, title and annotations, while its
 * description and inputSchema are a small inline core contract. No compact
 * schema uses `$ref`, `oneOf`, `anyOf` or `$defs`: a host that drops nested
 * schema combinators still sees the required fields and one valid minimal
 * request per tool. Variants and recipes stay behind get_modeling_reference.
 */

const SAFE_MAX = 9007199254740991

function int(extra = {}) {
  return { type: 'integer', minimum: 0, maximum: SAFE_MAX, ...extra }
}

function number(extra = {}) {
  return { type: 'number', ...extra }
}

function string(extra = {}) {
  return { type: 'string', minLength: 1, ...extra }
}

function stringList(extra = {}) {
  return { type: 'array', items: { type: 'string', minLength: 1 }, ...extra }
}

function vec3(description) {
  return {
    type: 'object',
    description,
    required: ['x', 'y', 'z'],
    properties: {
      x: { type: 'number' },
      y: { type: 'number' },
      z: { type: 'number' },
    },
  }
}

function quaternion(description) {
  return {
    type: 'object',
    description,
    required: ['x', 'y', 'z', 'w'],
    properties: {
      x: { type: 'number' },
      y: { type: 'number' },
      z: { type: 'number' },
      w: { type: 'number' },
    },
  }
}

function posScale(description) {
  return {
    type: 'object',
    description,
    required: ['x', 'y', 'z'],
    properties: {
      x: { type: 'number', exclusiveMinimum: 0 },
      y: { type: 'number', exclusiveMinimum: 0 },
      z: { type: 'number', exclusiveMinimum: 0 },
    },
  }
}

function rgba() {
  return {
    type: 'array',
    minItems: 4,
    maxItems: 4,
    items: { type: 'integer', minimum: 0, maximum: 255 },
  }
}

function requestId() {
  return string({
    maxLength: 128,
    description: 'Opaque poll token from the pending start result.',
  })
}

function commandTypesFromCatalog(fullCatalog) {
  const apply = fullCatalog.tools.find((tool) => tool.name === 'apply_edits')
  if (!apply) throw new Error('full catalog has no apply_edits tool')
  const defs = apply.inputSchema.$defs ?? {}
  const variants = apply.inputSchema.properties?.commands?.items?.oneOf
  if (!Array.isArray(variants) || variants.length === 0) {
    throw new Error('full apply_edits schema has no command variants')
  }
  const names = []
  const seen = new Set()
  for (const entry of variants) {
    if (typeof entry?.$ref !== 'string' || !entry.$ref.startsWith('#/$defs/')) {
      throw new Error('full apply_edits command variant must be a $defs reference')
    }
    const defName = entry.$ref.slice('#/$defs/'.length)
    const definition = defs[defName]
    if (!definition) throw new Error(`full apply_edits schema has no $defs.${defName}`)
    let type = definition.properties?.type?.const
    if (typeof type !== 'string') {
      const nested = Array.isArray(definition.oneOf)
        ? definition.oneOf
        : Array.isArray(definition.anyOf)
          ? definition.anyOf
          : []
      const consts = nested
        .map((variant) => variant?.properties?.type?.const)
        .filter((value) => typeof value === 'string')
      if (consts.length === 0) {
        throw new Error(`command $defs.${defName} carries no type discriminator`)
      }
      type = consts[0]
    }
    if (!seen.has(type)) {
      seen.add(type)
      names.push(type)
    }
  }
  return names
}

function primitiveKindsFromCatalog(fullCatalog) {
  const apply = fullCatalog.tools.find((tool) => tool.name === 'apply_edits')
  const kinds = apply?.inputSchema?.$defs?.addPart?.properties?.primitive?.enum
  if (
    !Array.isArray(kinds) ||
    kinds.length === 0 ||
    !kinds.every((kind) => typeof kind === 'string')
  ) {
    throw new Error('full apply_edits schema has no add-part primitive enum')
  }
  return kinds
}

function createPartSchema(primitiveKinds) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision', 'partId', 'primitive', 'dimensions'],
    properties: {
      baseRevision: int({
        description: 'Revision from inspect_scene; stale pins reject unchanged.',
      }),
      partId: string({
        maxLength: 128,
        pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
        description: 'Stable id for the new part, unique across parts and groups.',
      }),
      primitive: {
        type: 'string',
        enum: primitiveKinds,
        description:
          'Native primitive kind; dimensions are actual local lengths in meters.',
      },
      dimensions: {
        type: 'object',
        additionalProperties: false,
        minProperties: 1,
        description:
          'Actual local part lengths in meters (native extent × scale), before parent transforms. Omitted axes keep native size; a flat axis cannot be sized.',
        properties: {
          x: { type: 'number', exclusiveMinimum: 0 },
          y: { type: 'number', exclusiveMinimum: 0 },
          z: { type: 'number', exclusiveMinimum: 0 },
        },
      },
      position: vec3(
        'Parent-local pivot position {x,y,z} in meters; defaults to the origin.',
      ),
      parentGroupId: string({
        description: 'Existing parent group id; omitted means the scene root.',
      }),
      rotationDegrees: vec3(
        'Euler angles in degrees; requires rotationOrder and becomes a native quaternion.',
      ),
      rotationOrder: {
        type: 'string',
        enum: ['XYZ', 'XZY', 'YXZ', 'YZX', 'ZXY', 'ZYX'],
        description:
          'Explicit Euler order for rotationDegrees, using the editor fixed Euler convention (XYZ = X*Y*Z quaternion).',
      },
      color: {
        type: ['string', 'array'],
        pattern:
          '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$',
        minItems: 4,
        maxItems: 4,
        items: { type: 'integer', minimum: 0, maximum: 255 },
        description:
          'Solid base colour as a hex string (#rgb, #rgba, #rrggbb, #rrggbbaa) or [r,g,b,a] integers 0-255.',
      },
      name: string({
        maxLength: 120,
        description: 'Optional nonblank display name, at most 120 code points.',
      }),
    },
    examples: [
      {
        baseRevision: 7,
        partId: 'crate-1',
        primitive: 'box',
        dimensions: { x: 1.2, y: 0.8, z: 1 },
        position: { x: 0, y: 0.4, z: 0 },
        rotationDegrees: { x: 0, y: 45, z: 0 },
        rotationOrder: 'XYZ',
        color: '#c8963c',
        name: 'Crate',
      },
    ],
  }
}

function colorValue(description) {
  return {
    type: ['string', 'array'],
    pattern: '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$',
    minItems: 4,
    maxItems: 4,
    items: { type: 'integer', minimum: 0, maximum: 255 },
    description,
  }
}

function stylePartsSchema() {
  const stableId = string({
    maxLength: 128,
    pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
  })
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision', 'style'],
    properties: {
      baseRevision: int({
        description: 'Revision from inspect_scene; stale pins reject unchanged.',
      }),
      style: {
        type: 'string',
        enum: [
          'color',
          'material',
          'gradient',
          'stripes',
          'pattern',
          'panels',
          'detail',
        ],
        description:
          'color (solid), material (named reuse/create/update), gradient/stripes/pattern/panels (mapped paint), or detail (seeded detail-preset geometry).',
      },
      partIds: stringList({
        minItems: 1,
        maxItems: 32,
        description: 'Explicit stored part ids (1-32). Exactly one target selector.',
      }),
      groupId: string({
        description: 'Scoped group id; exactly one target selector.',
      }),
      includeDescendants: {
        type: 'boolean',
        description:
          'With groupId only: include parts in descendant groups (default false).',
      },
      faceIds: stringList({
        minItems: 1,
        maxItems: 32,
        description: 'Explicit stored face ids (1-32); required target for mapped paint except faceRefs.',
      }),
      faceRefs: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        description: 'Named primitive faces {partId,name} (1-32).',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['partId', 'name'],
          properties: {
            partId: string({ description: 'Stored part id.' }),
            name: string({
              maxLength: 128,
              description: 'Primitive face suffix such as front, top, side-0.',
            }),
          },
        },
      },
      color: colorValue(
        'Single colour as hex #rgb/#rgba/#rrggbb/#rrggbbaa or [r,g,b,a] 0-255.',
      ),
      palette: {
        type: 'array',
        minItems: 2,
        maxItems: 32,
        description:
          'Reusable palette of 2-32 colours used by gradient (evenly spaced stops), stripes, and panels.',
        items: colorValue(
          'Palette entry: hex string or [r,g,b,a] integers 0-255.',
        ),
      },
      direction: vec3(
        'Paint axis {x,y,z} for gradient/stripes; defaults to {x:1,y:0,z:0}.',
      ),
      period: number({
        exclusiveMinimum: 0,
        maximum: 1,
        description: 'Stripe width in u units (0,1].',
      }),
      phase: number({
        minimum: 0,
        exclusiveMaximum: 1,
        description: 'Stripe phase in [0,1), default 0.',
      }),
      pattern: {
        type: 'string',
        enum: ['window-grid', 'vent', 'grille', 'hazard-bands', 'dotted-lights'],
        description: 'Native paint-pattern kind.',
      },
      columns: int({ minimum: 1, maximum: 64 }),
      rows: int({ minimum: 1, maximum: 64 }),
      pitch: int({ minimum: 1, maximum: 1024 }),
      width: int({ minimum: 1, maximum: 1024 }),
      axis: { type: 'string', enum: ['horizontal', 'vertical'] },
      border: { type: 'boolean' },
      cross: { type: 'boolean' },
      materialId: string({
        maxLength: 128,
        description: 'Stable id for create, stored id for reuse/update.',
      }),
      materialName: string({
        maxLength: 120,
        description: 'Material display name; required for create.',
      }),
      materialAction: {
        type: 'string',
        enum: ['reuse', 'create', 'update'],
        description: 'Material action; defaults to reuse (assign existing material).',
      },
      preset: {
        type: 'string',
        enum: ['vent', 'access-cover', 'machinery', 'conduit'],
        description: 'Native detail-preset kind.',
      },
      outputGroupId: stableId,
      idPrefix: stableId,
      seed: int({
        maximum: 4294967295,
        description: 'Unsigned 32-bit seed for panels/detail.',
      }),
      density: number({
        minimum: 0,
        maximum: 4096,
        description: 'Panels use 0..1; detail presets use greater than 0 up to 4096.',
      }),
      maxCount: int({ minimum: 1, maximum: 256 }),
      scale: number({ exclusiveMinimum: 0, maximum: 1000 }),
      clearance: number({ minimum: 0 }),
    },
    examples: [
      {
        baseRevision: 7,
        style: 'stripes',
        faceIds: ['crate-1-face-front'],
        palette: ['#c8963c', '#2d3138'],
        direction: { x: 0, y: 1, z: 0 },
        period: 0.5,
      },
    ],
  }
}

function compactOnlyToolSchemas(primitiveKinds) {
  return {
    create_part: {
      title: 'Create a primitive part with dimensions',
      description:
        'Create one native primitive part at a caller-supplied stable id using actual local dimensions in meters, optional parent/position, explicit Euler order, name and hex or RGBA colour. Compiles to one atomic add-part plus set-dimensions batch; native validation, locks, budgets and Undo stay authoritative. Fetch get_modeling_reference topic=primitives for axes.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: createPartSchema(primitiveKinds),
    },
    style_parts: {
      title: 'Style parts, faces, materials and detail',
      description:
        'Apply solid colour, named material reuse/create/update, mapped gradient/stripes/pattern/panels, or seeded detail presets to explicit partIds, a scoped groupId or faceIds/faceRefs. Palette is reusable; mapped paint plans make-face-paintable plus paint in one atomic batch. Native validation, locks, atlas limits and Undo stay authoritative; reports bounded affected counts.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: stylePartsSchema(),
    },
  }
}

function applyEditsSchema(commandTypes) {
  const commandItem = {
    type: 'object',
    required: ['type'],
    properties: {
      type: {
        type: 'string',
        minLength: 1,
        enum: commandTypes,
        description:
          'Canonical edit command type. Fetch get_modeling_reference topic=index, topic=command or topic=intent for that command\'s fields, constraints and a minimal valid example.',
      },
      partId: string(),
      groupId: string(),
      nodeId: string(),
      clipId: string(),
      name: string({ maxLength: 120 }),
      position: vec3('Local or parent-relative position {x,y,z} in meters.'),
      rotation: quaternion('XYZW pose rotation quaternion.'),
      scale: posScale('Positive local scale {x,y,z}.'),
      color: rgba(),
      previewRevision: int({
        description: 'Pinned preview revision for previewable commands.',
      }),
    },
  }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['dslVersion', 'baseRevision', 'commands'],
    properties: {
      dslVersion: { type: 'integer', const: 1 },
      baseRevision: int({
        description: 'Revision from inspect_scene; stale pins reject unchanged.',
      }),
      label: string({ minLength: 1, maxLength: 120 }),
      includeCompactResult: { type: 'boolean' },
      previewDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      commands: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        description:
          'Canonical EditBatch commands in order, 1 to 64. The native editor validates every field and rejects unsafe batches unchanged. Fetch get_modeling_reference for command variants, recipes and examples.',
        items: commandItem,
      },
      chunks: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        description:
          'Optional chunked transaction variant (mutually exclusive with commands); see get_modeling_reference topic=command and topic=examples.',
        items: {
          type: 'object',
          required: ['commands'],
          properties: {
            commands: {
              type: 'array',
              minItems: 1,
              maxItems: 64,
              items: {
                type: 'object',
                required: ['type'],
                properties: {
                  type: { type: 'string', minLength: 1 },
                },
              },
            },
          },
        },
      },
    },
    examples: [
      {
        dslVersion: 1,
        baseRevision: 7,
        commands: [
          {
            type: 'add-part',
            primitive: 'box',
            position: { x: 0, y: 0, z: 0 },
          },
        ],
      },
    ],
  }
}

function inspectSceneSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: {
        type: 'object',
        additionalProperties: true,
        description:
          'Inspection query object. Start with {kind:"summary"}; use scoped parts/faces, edit-batch-preflight, geometry or other query kinds. Fetch get_modeling_reference topic=query for every kind\'s fields and recipes.',
        properties: {
          kind: {
            type: 'string',
            minLength: 1,
            description:
              'Query kind, for example summary, parts, faces, geometry, edit-batch-preflight or clips.',
          },
          cursor: {
            type: 'object',
            description:
              'Opaque continuation cursor {revision,offset,token?} from the previous page.',
          },
          groupId: string(),
          partId: string(),
          includeDescendants: { type: 'boolean' },
          fields: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Allowlisted projected field names; ids are always returned.',
          },
          batched: { type: 'boolean' },
        },
        required: ['kind'],
      },
    },
    examples: [{ query: { kind: 'summary' } }],
  }
}

function renderSceneSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision'],
    properties: {
      baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
      width: { type: 'integer', minimum: 16, maximum: 1024, default: 512 },
      height: { type: 'integer', minimum: 16, maximum: 1024, default: 512 },
      yawDegrees: number({ default: 0 }),
      tiltDegrees: number({ default: -20 }),
      clipId: string(),
      frame: int(),
      targetPartIds: stringList(),
      targetGroupIds: stringList(),
      padding: number({ minimum: 0, maximum: 10, default: 0 }),
      zoom: number({ exclusiveMinimum: 0, maximum: 1000, default: 1 }),
      view: {
        type: 'string',
        enum: ['front', 'back', 'left', 'right', 'three-quarter', 'top'],
      },
      projection: { type: 'string', enum: ['perspective', 'orthographic'] },
      fovDegrees: number({ exclusiveMinimum: 0, exclusiveMaximum: 180 }),
      cameraMode: { type: 'string', enum: ['physical'] },
      background: {
        description: 'transparent or an [r,g,b] array of 0-255 integers.',
      },
      ditheredLighting: { type: 'boolean' },
      antialias: { type: 'boolean' },
      outline: { type: 'boolean', default: false },
      camera: {
        type: 'object',
        description:
          'Explicit camera {position, target, optional up, projection, fovDegrees, orthoHeight}.',
      },
      cameraId: string(),
      previewBatch: { type: 'object' },
      isolateNodeIds: stringList(),
      visiblePixelTargets: stringList({ maxItems: 16 }),
      views: {
        type: 'array',
        items: { type: 'object' },
        description: 'Multi-view contact-sheet variant; see desktop-mcp docs.',
      },
      columns: { type: 'integer', minimum: 1 },
      frames: { type: 'array', items: int() },
      bakeCandidateId: string({ maxLength: 128 }),
      hidePartIds: stringList(),
      removePartIds: stringList(),
      lightDirection: vec3('Directional light vector for bake comparison.'),
    },
    examples: [{ baseRevision: 7 }],
  }
}

function exportSceneSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision'],
    properties: {
      baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
      mode: {
        type: 'string',
        enum: ['model-with-animations', 'model-only', 'animation-library'],
      },
      clipIds: stringList({
        description: 'Distinct stored clip ids for animation-library mode only.',
      }),
      rootGroupId: string({
        description: 'Scoped model-only root group id.',
      }),
      requestId: requestId(),
    },
    examples: [{ baseRevision: 7 }],
  }
}

function singleRevisionSchema(description, example = { baseRevision: 7 }) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision'],
    properties: {
      baseRevision: int({ description }),
    },
    examples: [example],
  }
}

function pendingPollSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision'],
    properties: {
      baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
      requestId: requestId(),
    },
    examples: [{ baseRevision: 7 }],
  }
}

function bakeSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['start', 'status', 'cancel', 'commit'],
      },
      baseRevision: int({ description: 'Revision pin for start/commit.' }),
      sourcePartIds: stringList(),
      receiverPartIds: stringList(),
      receiverFaceIds: stringList(),
      projectionDistance: number({ exclusiveMinimum: 0 }),
      normalStrength: number({ minimum: 0, maximum: 4 }),
      replaceExistingNormalLayer: { type: 'boolean' },
      supersample: { type: 'integer', minimum: 1, maximum: 4 },
      gutter: { type: 'integer', minimum: 0, maximum: 16 },
      jobId: string({ maxLength: 128 }),
      candidateId: string({ maxLength: 128 }),
      removePartIds: stringList(),
    },
    examples: [
      {
        action: 'status',
        jobId: 'bake-job-1',
      },
    ],
  }
}

function assignNormalMapSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision', 'textureId'],
    properties: {
      baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
      textureId: string({ description: 'Exact stored paint-page texture id.' }),
      requestId: requestId(),
      directXInput: { type: 'boolean' },
      strength: number({ minimum: 0, maximum: 4 }),
      enabled: { type: 'boolean' },
    },
    examples: [{ baseRevision: 7, textureId: 'texture-1' }],
  }
}

function referenceSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['topic'],
    properties: {
      topic: {
        type: 'string',
        enum: ['index', 'command', 'primitives', 'query', 'examples', 'intent'],
      },
      cursor: string({ maxLength: 128 }),
      name: string({ maxLength: 128 }),
      intent: string({ maxLength: 128 }),
    },
    examples: [{ topic: 'index' }],
  }
}

function compactToolSchemas(commandTypes) {
  return {
    inspect_scene: {
      description:
        'Read-only scene inspection. Prefer {query:{kind:"summary"}} for revision, identity and counts; use scoped parts/faces and other query kinds from get_modeling_reference topic=query. With no arguments returns the full inspection. Works disconnected only for summary discovery via initialize/tools/list; scene calls need the app.',
      inputSchema: inspectSceneSchema(),
    },
    apply_edits: {
      description:
        'Validate and apply one revision-pinned canonical EditBatchRequest as one undoable batch. Native editor validation is authoritative and rejects unknown fields, unsafe batches and stale revisions unchanged. Fetch get_modeling_reference topic=index, topic=command or topic=intent for command fields, constraints and recipes.',
      inputSchema: applyEditsSchema(commandTypes),
    },
    render_scene: {
      description:
        'Read-only render of the committed project at a pinned baseRevision: one PNG image block plus structured {ok,revision,width,height}. Core camera, clip sampling, framing and preview fields are inline.',
      inputSchema: renderSceneSchema(),
    },
    export_scene: {
      description:
        'Read-only export of the committed project at a pinned baseRevision: bundled, model-only or animation-library GLB as an embedded blob resource with structured {ok,revision,filename,mediaType,byteLength}. Oversized deliveries poll by requestId.',
      inputSchema: exportSceneSchema(),
    },
    save_project: {
      description:
        'Save the pinned committed document to the active authorized project destination with no dialog and no path returned. Returns the outcome, revision and dirty baseline.',
      inputSchema: singleRevisionSchema('Revision pin from inspect_scene.'),
    },
    snapshot_project: {
      description:
        'Read-only standalone native .lowpoly archive of the pinned committed document as an embedded blob resource; never writes a file or changes the dirty baseline.',
      inputSchema: singleRevisionSchema('Revision pin from inspect_scene.'),
    },
    new_project: {
      description:
        'Guarded replacement of the open project with a built-in template at a pinned revision. Dirty work requires local confirmation; no path or force flag is accepted.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['baseRevision', 'template'],
        properties: {
          baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
          template: { type: 'string', enum: ['blank', 'prop-starter'] },
        },
        examples: [{ baseRevision: 7, template: 'blank' }],
      },
    },
    open_project: {
      description:
        'Open a native project chosen by the user in the app file picker as a pending/poll request; never accepts a path. Start with baseRevision, poll with baseRevision and requestId.',
      inputSchema: pendingPollSchema(),
    },
    import_model: {
      description:
        'Append a locally picked glTF/GLB model as one undoable edit on the shared picker slot, as a pending/poll request; never accepts a path.',
      inputSchema: pendingPollSchema(),
    },
    insert_component: {
      description:
        'Insert a saved static native component archive on the shared picker slot with remapped ids, as a pending/poll request; never accepts a path.',
      inputSchema: pendingPollSchema(),
    },
    bake_surface_normals: {
      description:
        'Project source geometry to tangent-space normal maps through the shared cancellable job path (start/status/cancel/commit); commit is one undoable edit. Compare ready candidates with render_scene bakeCandidateId.',
      inputSchema: bakeSchema(),
    },
    assign_normal_map: {
      description:
        'Assign a user-picked normal PNG to one named paint page textureId at a pinned revision, with optional channel/strength controls; pending/poll requestId supported and no path or bytes are accepted.',
      inputSchema: assignNormalMapSchema(),
    },
    get_modeling_reference: {
      description:
        'Offline modeling reference served from the embedded schema (works while the app is closed): topic=index pages all command names, topic=command returns one command schema/defaults, topic=primitives returns axes conventions, topic=query returns inspection recipes, topic=examples returns validated batches, and topic=intent searches commands by plain-language intent with a minimal example.',
      inputSchema: referenceSchema(),
    },
  }
}

export function buildCompactCatalog(fullCatalog) {
  if (!fullCatalog || typeof fullCatalog !== 'object') {
    throw new Error('full catalog must be an object')
  }
  if (!Array.isArray(fullCatalog.tools)) {
    throw new Error('full catalog must carry a tools array')
  }
  const commandTypes = commandTypesFromCatalog(fullCatalog)
  const primitiveKinds = primitiveKindsFromCatalog(fullCatalog)
  const schemas = compactToolSchemas(commandTypes)
  const compactOnly = compactOnlyToolSchemas(primitiveKinds)
  const compactNames = new Set(Object.keys(schemas))
  const seen = new Set()
  const tools = fullCatalog.tools.map((fullTool) => {
    const override = schemas[fullTool.name]
    if (!override) {
      throw new Error(`compact catalog has no explicit schema for tool ${fullTool.name}`)
    }
    if (seen.has(fullTool.name)) {
      throw new Error(`duplicate compact tool ${fullTool.name}`)
    }
    seen.add(fullTool.name)
    const compact = {
      name: fullTool.name,
      title: fullTool.title,
      description: override.description,
      annotations: fullTool.annotations,
      inputSchema: override.inputSchema,
    }
    return JSON.parse(JSON.stringify(compact))
  })
  for (const name of compactNames) {
    if (!seen.has(name)) {
      throw new Error(`compact tool ${name} is not present in the full catalog`)
    }
  }
  for (const [name, override] of Object.entries(compactOnly)) {
    if (seen.has(name)) {
      throw new Error(`compact-only tool ${name} collides with a full catalog tool`)
    }
    seen.add(name)
    tools.push(
      JSON.parse(
        JSON.stringify({
          name,
          title: override.title,
          description: override.description,
          annotations: override.annotations,
          inputSchema: override.inputSchema,
        }),
      ),
    )
  }
  return {
    serverName: fullCatalog.serverName,
    tools,
  }
}
