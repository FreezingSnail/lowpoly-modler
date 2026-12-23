/**
 * Compact MCP tool catalog source (lowpoly-modler-dtw.3).
 *
 * Built deterministically from the full scene-tools catalog so every compact
 * full-profile tool keeps the same name, order, title and annotations, while
 * its description and inputSchema are a small inline core contract. Explicit
 * compact-only tools (create_part, render_preview, inspect_object, review_model)
 * are appended after the full-parity tools without changing the released full
 * catalog. No
 * compact schema uses `$ref`, `oneOf`, `anyOf` or `$defs`: a host that drops
 * nested schema combinators still sees the required fields and one valid
 * minimal request per tool. Variants and recipes stay behind
 * get_modeling_reference.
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

function placementSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['relativeTo'],
    description:
      'Place relative to a named face or anchor. relativeTo names an existing part id (or one created earlier in the same batch). Use face with an exact generated suffix such as top, bottom, front, back, left, right or side-0, or side with on-top, on-bottom, on-front, on-back, on-left or on-right. gap is clearance in meters >= 0; align lists world axes to center on the target and defaults to the lateral axes of a named face; axis optionally sets the node-local contact axis. Do not mix face and side, align on the face normal, or combine with an explicit position.',
    properties: {
      relativeTo: string({
        maxLength: 128,
        description: 'Target part id from inspect_scene or a stable id created earlier in the same batch.',
      }),
      face: string({
        maxLength: 128,
        description: 'Exact generated face suffix on the target part, for example top, bottom, front, back, left, right or side-0.',
      }),
      side: {
        type: 'string',
        enum: ['on-top', 'on-bottom', 'on-front', 'on-back', 'on-left', 'on-right'],
        description: 'Named side alias for a face suffix.',
      },
      align: {
        type: 'array',
        items: { type: 'string', enum: ['x', 'y', 'z'] },
        description: 'World axes whose bounds centres match the target. Defaults to lateral axes for a named face; [] skips centering.',
      },
      gap: {
        type: 'number',
        minimum: 0,
        description: 'Clearance in meters >= 0 along the face normal; default 0 is flush.',
      },
      axis: vec3('Optional node-local signed contact axis pointing into the target face.'),
    },
  }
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
      placement: placementSchema(),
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

function repeatSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision', 'kind', 'idPrefix'],
    properties: {
      baseRevision: int({
        description: 'Revision from inspect_scene; stale pins reject unchanged.',
      }),
      kind: {
        type: 'string',
        enum: ['linear', 'radial', 'mirror'],
        description:
          'linear = part row along offset; radial = part or group ring around axis/pivot by degrees; mirror = one part or group reflection across an axis plane through the parent origin.',
      },
      partId: string({
        maxLength: 512,
        description:
          'Stored part id source; provide exactly one of partId or groupId. linear requires partId; radial and mirror accept partId or groupId.',
      }),
      groupId: string({
        maxLength: 512,
        description:
          'Stored group id source; provide exactly one of partId or groupId. linear rejects groupId; radial/mirror accept it.',
      }),
      idPrefix: string({
        maxLength: 128,
        pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
        description:
          'Stable id base; never created itself. Part arrays create `${idPrefix}-${k}`; radial groups create placement `${idPrefix}-${k}` and copied nodes `${idPrefix}-${k}-${sourceId}`; mirrors create `${idPrefix}-${sourceId}`.',
      }),
      count: int({
        minimum: 1,
        maximum: 256,
        description:
          'Total step count including the source when includeSource is true (default); required for linear/radial, omit for mirror (one mirrored copy).',
      }),
      includeSource: {
        type: 'boolean',
        default: true,
        description:
          'linear/radial only: true keeps step 0 as the existing source (same id) and creates steps 1..count-1; false creates count new copies and leaves the source uncounted. Mirror never moves or counts the source.',
      },
      offset: vec3(
        'linear only: parent-local spacing in meters added once per step; step k sits at source + k*offset.',
      ),
      axis: {
        type: 'string',
        enum: ['x', 'y', 'z'],
        description:
          'radial/mirror only: parent-local rotation axis or mirror-plane axis.',
      },
      pivot: vec3(
        'radial only: parent-local rotation centre in meters for every computed copy placement.',
      ),
      sweepDegrees: number({
        minimum: -360,
        maximum: 360,
        description:
          'radial only: signed total sweep in degrees. ±360 is a seam-free circle (divides by total slots, no copy duplicates the source); smaller magnitudes are endpoint-inclusive arcs (divides by slots-1).',
      }),
      phaseDegrees: number({
        description:
          'radial only: initial angle offset in degrees added to every copy step; the included source never moves.',
      }),
      alignRotation: {
        type: 'boolean',
        default: true,
        description:
          'radial only: true composes each copy step axis rotation with the source rotation; false keeps the source rotation verbatim.',
      },
      name: string({
        maxLength: 120,
        description:
          'mirror only: optional nonblank display name for the mirrored root group or part.',
      }),
    },
    examples: [
      {
        baseRevision: 7,
        kind: 'linear',
        partId: 'post-1',
        count: 4,
        offset: { x: 2, y: 0, z: 0 },
        idPrefix: 'posts',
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

function buildAssemblySchema(primitiveKinds) {
  const stableId = string({
    maxLength: 128,
    pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
  })
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision', 'steps'],
    properties: {
      baseRevision: int({
        description: 'Revision from inspect_scene; stale pins reject unchanged.',
      }),
      preflight: {
        type: 'boolean',
        description:
          'true plans the expanded batch through the read-only native edit-batch-preflight query and never applies; false/omitted applies once.',
      },
      palette: {
        type: 'object',
        minProperties: 1,
        maxProperties: 32,
        additionalProperties: colorValue(
          'Named shared colour: hex string or [r,g,b,a] integers 0-255.',
        ),
        description:
          'Optional stable-id aliases for shared colours referenced by step colorRef.',
      },
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        description:
          'Ordered explicit steps (1-64), expanded into one native batch of at most 64 commands. Rejects nested batches, duplicate ids, forward references and ambiguous color overrides before forwarding.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['op'],
          properties: {
            op: {
              type: 'string',
              enum: ['group', 'create_part', 'assemble', 'repeat', 'style'],
              description:
                'group (create-group), create_part, assemble (placement/attach/fit/connect/mirror), repeat (row/ring/mirror), or style (style_parts).',
            },
            groupId: string({
              maxLength: 512,
              description: 'group: new stable group id.',
            }),
            name: string({
              maxLength: 120,
              description: 'group: nonblank display name; assemble/repeat mirror optional name.',
            }),
            parentGroupId: string({
              maxLength: 512,
              description: 'group/create_part/assemble/connect parent group id (existing or earlier step).',
            }),
            partId: string({
              maxLength: 512,
              description: 'Stable new id (create_part/connect) or existing part id (assemble/fit/mirror, repeat).',
            }),
            primitive: {
              type: 'string',
              enum: primitiveKinds,
              description:
                'create_part: native primitive kind; assemble connect: box or cylinder only.',
            },
            dimensions: {
              type: 'object',
              additionalProperties: false,
              minProperties: 1,
              properties: {
                x: { type: 'number', exclusiveMinimum: 0 },
                y: { type: 'number', exclusiveMinimum: 0 },
                z: { type: 'number', exclusiveMinimum: 0 },
              },
            },
            position: vec3('create_part: parent-local pivot position in meters.'),
            rotationDegrees: vec3('create_part: Euler angles in degrees; requires rotationOrder.'),
            rotationOrder: {
              type: 'string',
              enum: ['XYZ', 'XZY', 'YXZ', 'YZX', 'ZXY', 'ZYX'],
            },
            color: colorValue(
              'Solid colour as hex or [r,g,b,a]; cannot be combined with colorRef.',
            ),
            colorRef: stableId,
            placement: placementSchema(),
            mode: {
              type: 'string',
              enum: ['placement', 'attach', 'fit', 'connect', 'mirror'],
            },
            nodeId: string({
              maxLength: 512,
              description: 'assemble attach: existing part or group id.',
            }),
            offset: vec3('assemble attach: optional parent-local pivot offset.'),
            preserveWorld: { type: 'boolean' },
            from: vec3('assemble fit/connect: world start endpoint.'),
            to: vec3('assemble fit/connect: world end endpoint.'),
            axis: {
              type: 'string',
              enum: ['x', 'y', 'z', '-x', '-y', '-z', 'horizontal', 'vertical'],
            },
            size: number({ exclusiveMinimum: 0 }),
            segments: { type: 'integer', enum: [8, 16, 32] },
            idPrefix: stableId,
            kind: { type: 'string', enum: ['linear', 'radial', 'mirror'] },
            count: int({ minimum: 1, maximum: 256 }),
            includeSource: { type: 'boolean' },
            pivot: vec3('repeat radial: parent-local rotation centre.'),
            sweepDegrees: number({ minimum: -360, maximum: 360 }),
            phaseDegrees: number(),
            alignRotation: { type: 'boolean' },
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
            },
            partIds: stringList({ minItems: 1, maxItems: 32 }),
            includeDescendants: { type: 'boolean' },
            faceIds: stringList({ minItems: 1, maxItems: 32 }),
            faceRefs: {
              type: 'array',
              minItems: 1,
              maxItems: 32,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['partId', 'name'],
                properties: {
                  partId: string(),
                  name: string({ maxLength: 128 }),
                },
              },
            },
            palette: {
              type: 'array',
              minItems: 2,
              maxItems: 32,
              items: colorValue('Style paint palette entry.'),
            },
            direction: vec3('style gradient/stripes: paint axis.'),
            period: number({ exclusiveMinimum: 0, maximum: 1 }),
            phase: number({ minimum: 0, exclusiveMaximum: 1 }),
            pattern: {
              type: 'string',
              enum: ['window-grid', 'vent', 'grille', 'hazard-bands', 'dotted-lights'],
            },
            columns: int({ minimum: 1, maximum: 64 }),
            rows: int({ minimum: 1, maximum: 64 }),
            pitch: int({ minimum: 1, maximum: 1024 }),
            width: int({ minimum: 1, maximum: 1024 }),
            border: { type: 'boolean' },
            cross: { type: 'boolean' },
            materialId: string({
              maxLength: 512,
              description: 'style material: stable id for create or stored id for reuse/update.',
            }),
            materialName: string({ maxLength: 120 }),
            materialAction: { type: 'string', enum: ['reuse', 'create', 'update'] },
            preset: {
              type: 'string',
              enum: ['vent', 'access-cover', 'machinery', 'conduit'],
            },
            outputGroupId: stableId,
            seed: int({ maximum: 4294967295 }),
            density: number({ minimum: 0, maximum: 4096 }),
            maxCount: int({ minimum: 1, maximum: 256 }),
            scale: number({ exclusiveMinimum: 0, maximum: 1000 }),
            clearance: number({ minimum: 0 }),
          },
        },
      },
    },
    examples: [
      {
        baseRevision: 0,
        preflight: true,
        palette: { case: '#556070' },
        steps: [
          { op: 'group', groupId: 'kiosk', name: 'Kiosk' },
          {
            op: 'create_part',
            partId: 'base',
            parentGroupId: 'kiosk',
            primitive: 'box',
            dimensions: { x: 2, y: 0.2, z: 1 },
            position: { x: 0, y: 0.1, z: 0 },
            colorRef: 'case',
          },
          {
            op: 'create_part',
            partId: 'case',
            parentGroupId: 'kiosk',
            primitive: 'box',
            dimensions: { x: 1.8, y: 1, z: 0.8 },
            placement: { relativeTo: 'base', face: 'top' },
            colorRef: 'case',
          },
        ],
      },
    ],
  }
}

function compactOnlyToolSchemas(primitiveKinds) {
  return {
    create_part: {
      title: 'Create a primitive part with dimensions',
      description:
        'Create one native primitive part at a caller-supplied stable id using actual local dimensions in meters, optional parent/position, explicit Euler order, name, colour and placement relative to a named face or anchor. Compiles to one atomic add-part, set-dimensions and placement batch; native validation, locks, keys, budgets and Undo stay authoritative. Fetch get_modeling_reference topic=primitives for axes.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: createPartSchema(primitiveKinds),
    },
    repeat: {
      title: 'Repeat a part or group as a row, ring or mirror',
      description:
        'Repeat one part or group in one atomic batch: linear row (offset spacing), radial ring (axis, pivot, sweepDegrees/phaseDegrees, alignRotation, seam-free ±360) or axis-plane mirror. count includes the source by default; ids are `${idPrefix}-${k}` or `${idPrefix}-${sourceId}`. Native planner enforces locks, collisions and expansion budgets; result carries bounded compact counts and ids.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: repeatSchema(),
    },
    assemble: {
      title: 'Place, attach, span, connect or mirror parts',
      description:
        'Atomically place, attach, span, connect or mirror existing parts/groups via mode: placement (face/side/align/gap), attach (preserve placement or explicit parent-local offset), fit (centered part between world endpoints), connect (box/cylinder strut between world endpoints), mirror (part/group across parent-local axis plane). Native planner owns locks, keys, refs, tolerances and single-step Undo.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['baseRevision'],
        properties: {
          baseRevision: int({
            description: 'Revision from inspect_scene; stale pins reject unchanged.',
          }),
          mode: {
            type: 'string',
            enum: ['placement', 'attach', 'fit', 'connect', 'mirror'],
            description:
              'Operation mode. Omit only for legacy placement with partId + placement.',
          },
          partId: string({
            maxLength: 512,
            description:
              'Stored part id for placement/fit/mirror source, or stable new id for a connect strut.',
          }),
          groupId: string({
            maxLength: 512,
            description: 'Stored group id mirror source; provide exactly one of partId or groupId.',
          }),
          nodeId: string({
            maxLength: 512,
            description: 'Existing stored part or group id to attach.',
          }),
          placement: placementSchema(),
          parentGroupId: string({
            maxLength: 512,
            description:
              'Existing parent group id for attach or connect (connect endpoints stay world space).',
          }),
          offset: vec3(
            'attach only: parent-local pivot position {x,y,z} in meters; omit with preserveWorld true to reparent without a jump.',
          ),
          preserveWorld: {
            type: 'boolean',
            default: true,
            description:
              'attach only: true (default) keeps world rotation/scale; false keeps local rotation/scale. Omit offset for placement-preserving reparent.',
          },
          from: vec3('World-space start endpoint {x,y,z} in meters for fit/connect.'),
          to: vec3('World-space end endpoint {x,y,z} in meters for fit/connect; must differ from from.'),
          axis: {
            type: 'string',
            enum: ['x', 'y', 'z', '-x', '-y', '-z'],
            description:
              'fit: part-local canonical long axis (all six signed values); mirror: parent-local plane normal (x, y or z only).',
          },
          primitive: {
            type: 'string',
            enum: ['box', 'cylinder'],
            description: 'connect only: strut primitive kind.',
          },
          size: {
            type: 'number',
            exclusiveMinimum: 0,
            description: 'connect only: transverse width/diameter in meters, finite and > 0.',
          },
          segments: {
            type: 'integer',
            enum: [8, 16, 32],
            description: 'connect only: cylinder radial segments; rejected on box struts.',
          },
          idPrefix: string({
            maxLength: 128,
            pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
            description:
              'mirror only: stable id base; generated mirrored ids are `${idPrefix}-${sourceId}` and the prefix is never created.',
          }),
          name: string({
            maxLength: 120,
            description: 'Optional nonblank display name for connect strut or mirrored root.',
          }),
          color: {
            type: ['string', 'array'],
            pattern:
              '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$',
            minItems: 4,
            maxItems: 4,
            items: { type: 'integer', minimum: 0, maximum: 255 },
            description:
              'connect only: strut solid colour as hex string or [r,g,b,a] integers 0-255.',
          },
        },
        examples: [
          {
            baseRevision: 7,
            partId: 'cap-1',
            placement: { relativeTo: 'building-1', face: 'top', gap: 0.25 },
          },
        ],
      },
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
    build_assembly: {
      title: 'Build a multi-part assembly in one atomic batch',
      description:
        'Compile ordered explicit steps (group, create_part, assemble, repeat, style) with optional shared palette/material resolution into one revision-pinned native batch of at most 64 commands. Preflight is read-only through the native planner; apply commits once with native locks/Undo. Rejects duplicate ids, forward references, ambiguous color overrides and nested batches with step-indexed guidance.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: buildAssemblySchema(primitiveKinds),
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
    // Compact hosts can discard combinators. Require the common envelope
    // and let native validation enforce the commands/chunks exclusive choice.
    required: ['dslVersion', 'baseRevision'],
    description: 'Supply exactly one of commands or chunks. Chunks share one revision, atomic result and undo step.',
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
      remember: {
        const: true,
        description: 'Opt in to retaining this successful TOON read for an unchanged receipt. Applies only to clips, cameras, keys, camera-keys, parts and groups; mutually exclusive with ifUnchanged.',
      },
      ifUnchanged: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        pattern: '^[A-Za-z0-9_-]+$',
        description: 'Conditional read token. Requires query; mutually exclusive with remember. Exact retained query returns {kind,revision,unchanged:true,cacheToken}; stale, missing or mismatched tokens return fresh full rows.',
      },
      query: {
        type: 'object',
        additionalProperties: true,
        description:
          'Inspection query object. Start with {kind:"summary"}; use scoped parts/faces, edit-batch-preflight, geometry or other query kinds. weld-preview previews one weld-parts command\'s blockers/impact. Fetch get_modeling_reference topic=query for every kind\'s fields and recipes.',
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
          playbackWindowMs: { type: 'integer', minimum: 250, maximum: 5000 },
          cameraId: string({
            description:
              'Saved camera id scope (cameras) or required target (camera-keys).',
          }),
          clipId: string({
            description: 'Committed clip id scope (keys, camera-keys, spatial).',
          }),
          nodeIds: {
            type: 'array',
            minItems: 1,
            maxItems: 32,
            uniqueItems: true,
            items: string(),
            description:
              'For keys, filter to 1-32 distinct exact stored node ids; cannot combine with nodeId or includeDescendants.',
          },
          channels: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: { enum: ['position', 'rotation', 'scale'] },
            description:
              'For keys, project this nonempty unique transform channel subset; omitted means all channels.',
          },
          frame: int({
            description: 'Non-negative frame sampling with clipId.',
          }),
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
      thumbnail: {
        type: 'boolean',
        description: 'When true, cap the output long edge at 320px while preserving aspect ratio and use 0.08 safe padding unless explicit padding or a fixed/saved/sequence camera applies. Single render only; incompatible with views and frames sheets; rejects results below the 16px minimum dimension.',
      },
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
          'Explicit camera {position, target, optional up, projection, fovDegrees, orthoHeight, shift {x,y}, near, far}; shift is normalized framing shift, near/far are paired manual clip planes.',
      },
      cameraId: string(),
      previewBatch: { type: 'object' },
      isolateNodeIds: stringList(),
      visiblePixelTargets: stringList({ maxItems: 16 }),
      visiblePixelMasks: {
        type: 'boolean',
        description:
          'With visiblePixelTargets (or alone for the scene mask), return bit-packed scene/visible/silhouette ID masks plus composition evidence (normalized occupied bounds, edge margins, visible fraction, documented local silhouette-edge luminance contrast, separate occlusion/clipping/deliberate-crop/transparency/transparent-foreground/subpixel-mask/unknown-background/missing-mask flags and FNV-1a mask digests) and baseline metrics (membership, counts, mapped/normal-mapped world surface fractions) in visiblePixels/baselineMetrics. Sampled frames only; never infers unsampled poses or an artistic score. Incompatible with views/frames.',
      },
      animated: {
        type: 'boolean',
        description:
          'With cameraId, clipId and frame: resolve that saved camera through the shared shot resolver using the clip camera lane at the frame; incompatible with storedCamera, views, frames, camera and fit controls. Returns animatedCamera metadata and resolved matrices; omitting stays static.',
      },
      deliberateCropTargets: {
        type: 'array',
        minItems: 1,
        maxItems: 16,
        items: { type: 'string', minLength: 1, pattern: '\\S' },
        description:
          '1-16 distinct target ids (a subset of visiblePixelTargets) whose frame-edge clipping is declared intentional; matching clipped compositions gain clipping.deliberateCrop and the deliberate-crop flag.',
      },
      storedCamera: {
        type: 'object',
        description:
          'Internal/advanced fixed matrices {viewMatrix,projectionMatrix,pivot,angleDegrees,...} reused verbatim without auto-fitting for baseline comparison; rejects fit/camera selectors.',
      },
      views: {
        type: 'array',
        items: { type: 'object' },
        description: 'Multi-view contact-sheet variant; see desktop-mcp docs.',
      },
      columns: { type: 'integer', minimum: 1 },
      frames: { type: 'array', items: int() },
      repeat: { type: 'boolean' },
      frameStep: int({ minimum: 1 }),
      fps: number({ exclusiveMinimum: 0 }),
      startFrame: int(),
      endFrame: int({ minimum: 1 }),
      speed: number({ exclusiveMinimum: 0 }),
      direction: { type: 'string', enum: ['forward', 'reverse', 'bounce'] },
      paletteBudget: { type: 'string', enum: ['low', 'high'] },
      dither: { type: 'boolean' },
      alphaPolicy: { type: 'string', enum: ['binary', 'composite'] },
      bakeCandidateId: string({ maxLength: 128 }),
      hidePartIds: stringList(),
      removePartIds: stringList(),
      lightDirection: vec3('Directional light vector for bake comparison.'),
    },
    examples: [{ baseRevision: 7 }],
  }
}

function candidateListSchema(description) {
  return {
    type: 'array',
    minItems: 2,
    maxItems: 3,
    description,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'previewBatch'],
      properties: {
        id: string({
          maxLength: 120,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
          description:
            'Distinct candidate id; image blocks are unlabeled and ordered by candidates[].',
        }),
        previewBatch: {
          type: 'object',
          description:
            'Edit batch pinned to baseRevision with 1-64 additive neutral geometry/group commands only (no paint, material, key, animation or destructive commands).',
        },
      },
    },
  }
}

function reviewLimitsSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    description:
      'Optional review loop limits; may only narrow mode C bounds. Defaults maxReviewRounds 3, maxRetriesPerFinding 2, maxFindings 16.',
    properties: {
      maxReviewRounds: int({ minimum: 1, maximum: 8 }),
      maxRetriesPerFinding: int({ minimum: 0, maximum: 4 }),
      maxFindings: int({ minimum: 1, maximum: 16 }),
    },
  }
}

function renderPreviewSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision'],
    properties: {
      baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
      width: {
        type: 'integer',
        minimum: 16,
        maximum: 1024,
        default: 256,
        description:
          'Cell width in pixels; the composed sheet stays within 1024 per side.',
      },
      height: {
        type: 'integer',
        minimum: 16,
        maximum: 1024,
        default: 256,
        description:
          'Cell height in pixels; the composed sheet stays within 1024 per side.',
      },
      views: {
        type: 'array',
        minItems: 1,
        maxItems: 9,
        default: ['front', 'side', 'three-quarter'],
        items: {
          type: 'string',
          enum: [
            'front',
            'side',
            'left',
            'right',
            'three-quarter',
            'back',
            'top',
          ],
        },
        description:
          'Ordered view presets; side maps to left (+X). Defaults to front, side and three-quarter.',
      },
      cells: {
        type: 'array',
        minItems: 1,
        maxItems: 9,
        items: {
          type: 'object',
          description:
            'Explicit comparison cell { view | cameraId | source:{kind:\"sequence\"}, optional frame, optional clipId, optional animated }. Sequence cells require clipId (top-level or cell) and frame; explicit cameraId overrides ignore clip cuts.',
        },
        description:
          'Explicit view/cameraId/sequence + frame cell pairs for one bounded comparison sheet; incompatible with views. Sequence cells resolve the clip hard-cut camera at each source frame; explicit camera cells ignore cuts. With clipId returns sourceFrames, gate, sheet, timing, coverage, settings and per-cell matrices.',
      },
      columns: {
        type: 'integer',
        minimum: 1,
        maximum: 9,
        description:
          'Sheet grid columns; defaults to min(3, view count).',
      },
      targetPartIds: stringList(),
      targetGroupIds: stringList(),
      padding: number({ minimum: 0, maximum: 10, default: 0 }),
      zoom: number({ exclusiveMinimum: 0, maximum: 1000, default: 1 }),
      isolateNodeIds: stringList({
        minItems: 1,
        description:
          'Physical isolate node ids (parts or groups); implies cameraMode physical.',
      }),
      clipId: string({
        description:
          'Committed clip id driving cell sampling defaults and the shared output clock.',
      }),
      repeat: { type: 'boolean' },
      frameStep: int({ minimum: 1 }),
      fps: number({ exclusiveMinimum: 0 }),
      startFrame: int(),
      endFrame: int({ minimum: 1 }),
      speed: number({ exclusiveMinimum: 0 }),
      direction: { type: 'string', enum: ['forward', 'reverse', 'bounce'] },
      background: {
        description: "Solid background [r,g,b] integers or 'transparent'.",
      },
      paletteBudget: { type: 'string', enum: ['low', 'high'] },
      dither: { type: 'boolean' },
      alphaPolicy: { type: 'string', enum: ['binary', 'composite'] },
      candidates: candidateListSchema(
        'Optional 2-3 additive neutral alternatives compared read-only through previewBatch at shared framing and lighting; returns unlabeled image blocks in candidates[] order plus comparison status.',
      ),
    },
    examples: [{ baseRevision: 7 }],
  }
}

function compactOnlyTools() {
  return [
    {
      name: 'render_preview',
      title: 'Render a multi-angle preview sheet',
      description:
        'Read-only multi-angle preview at a pinned baseRevision: preset views or explicit view/cameraId/sequence + frame cells in one bounded labeled contact sheet with compact cells metadata. Optional focused targets, padding, zoom, isolation, clipId and output-clock settings return normalized plan metadata, matrices and coverage. Returns image/png content plus bounded metadata; errors pass through unchanged.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: renderPreviewSchema(),
    },
  ]
}

function exportSceneSchema(full) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision'],
    properties: {
      baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
      ...full?.properties,
      mode: {
        type: 'string',
        enum: ['model-with-animations', 'model-only', 'animation-library'],
      },
      clipIds: stringList({
        description: 'Distinct clip ids for GIF or animation-library mode.',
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
      posePolicy: { type: 'string', enum: ['strict', 'rigid-rest'] },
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

function inspectObjectSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      nodeId: string({
        description:
          'Exact stored part or group id to inspect. Omit when selection is true.',
      }),
      selection: {
        type: 'boolean',
        description:
          'True to resolve selected part, group and face ids only (no mesh rows); omit nodeId.',
      },
      baseRevision: int({
        description:
          'Optional revision pin; a changed current revision rejects stale-revision.',
      }),
    },
    examples: [{ nodeId: 'part-1' }],
  }
}

function inspectObjectToolSchema() {
  return {
    inspect_object: {
      title: 'Inspect object bounds and contacts',
      description:
        'Compact read-only inspect of one stored part or group (nodeId) or selected ids (selection:true). Projects one revision-pinned spatial and contact-graph read: local/world orientation, world center, size, +Y top/bottom, touching ids, gap and isolation evidence; labels coordinate frames, mesh vs world bounds, empty/missing bounds and truncated contact data. No mesh vertices/edges/face loops; no scene changes.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: inspectObjectSchema(),
    },
  }
}

function reviewModelSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['baseRevision'],
    properties: {
      baseRevision: int({
        description:
          'Revision pin from inspect_scene; every query and the optional preview must match it.',
      }),
      captureBaseline: {
        type: 'boolean',
        default: false,
        description:
          'Capture an immutable fixed-framing baseline (1-3 views from visibilityChecks, up to 16 targets per view) in a generation-scoped in-memory cache (max 4, 30 min TTL, 8 MiB, oldest eviction; expires on helper restart, revocation or project replacement) including animated moving-camera resolution, composition margins/contrast/mask digests per target, and return an opaque baselineId plus scope receipt. Read-only: never edits or changes selection/playhead/history/revision.',
      },
      compareTo: string({
        maxLength: 256,
        description:
          'Opaque baselineId returned by captureBaseline:true to compare against at the current baseRevision. Mutually exclusive with captureBaseline. Reuses stored fixed/animated camera matrices without auto-fitting and requires matched matrices; reports silhouette IoU, visibility/surface/count deltas, per-target visibility changes, fixed-view appearance (lighting changes confound color) and matched sampled-frame composition margins/contrast deltas with separate occlusion/clipping/deliberate-crop/transparency/transparent-foreground/missing-masks/missing-composition/lighting/matrix flags and worst sampled frame ids/digests; flags missing/changed cameras, deleted targets, altered membership and incompatible poses, skipping uncertain deltas. Unknown/expired/evicted/replaced/revoked handles reject with fresh-capture guidance. Read-only.',
      }),
      includePreview: {
        type: 'boolean',
        default: false,
        description:
          'Also render one preset contact sheet at the same pinned revision; false returns text only.',
      },
      views: {
        type: 'array',
        minItems: 1,
        maxItems: 9,
        items: {
          type: 'string',
          enum: [
            'front',
            'side',
            'left',
            'right',
            'three-quarter',
            'back',
            'top',
          ],
        },
        description:
          'Preview view presets when includePreview is true; defaults front, side and three-quarter.',
      },
      gapTolerance: number({
        minimum: 0,
        maximum: 1000,
        default: 0,
        description:
          'Contact tolerance in meters passed to contact-graph; gaps within it count as contact.',
      }),
      nearGap: number({
        minimum: 0,
        maximum: 1000,
        default: 0.05,
        description:
          'Near-gap threshold in meters passed to contact-graph; must be >= gapTolerance.',
      }),
      target: {
        type: 'object',
        additionalProperties: false,
        minProperties: 1,
        description:
          'Optional world-meter extents to compare with measured dimensions; results are pass/partial/fail facts, not quality scores.',
        properties: {
          width: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
          height: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
          depth: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
          absoluteTolerance: {
            type: 'number',
            minimum: 0,
            maximum: 1000,
            default: 0.05,
          },
          relativeTolerance: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            default: 0.02,
          },
        },
      },
      visibilityChecks: {
        type: 'array',
        minItems: 1,
        maxItems: 16,
        description:
          'Optional visibility and composition measurements against saved cameras or preset views (at most 3 distinct views, 16 distinct ids per view). Each entry names exactly one of cameraId or view and 1-16 targetIds; optional clipId+frame or frame samples that pose; clipId requires frame; animated requires saved cameraId plus clipId and frame (moving camera-lane resolution with matrices and seam evidence); deliberateCrop declares clipped target edges intentional. Uses all occluders, once per distinct view/pose; zero silhouette is unmeasurable in framing, zero visible with positive silhouette is occluded in that view; alpha/masked and subpixel targets are approximate. Composition evidence reports normalized occupied bounds, edge margins, visible fraction and documented local silhouette-edge luminance contrast plus separate occlusion/clipping/deliberate-crop/transparency/transparent-foreground/missing-masks/missing-composition/unknown-background flags and sampled-frame digests; worst sampled frames and category ids with omitted counts are listed separately by weak margin/contrast with paging across calls at the same baseRevision and fixed framing; seam and coverage evidence come from the shared shot semantics and never infer unsampled poses or full coverage, and no universal artistic score is imposed. Never includes an image.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['targetIds'],
          description:
            'One visibility check: exactly one of cameraId (saved camera) or view (preset), plus targetIds, optional clipId/frame, animated (cameraId+clipId+frame) and deliberateCrop.',
          properties: {
            cameraId: string({
              description: 'Saved camera id; mutually exclusive with view.',
            }),
            view: {
              type: 'string',
              enum: ['front', 'back', 'left', 'right', 'three-quarter', 'top'],
              description: 'Preset view name; mutually exclusive with cameraId.',
            },
            targetIds: stringList({
              minItems: 1,
              maxItems: 16,
              description:
                '1-16 distinct stored part/group ids whose visible and silhouette pixels are measured with all occluders present.',
            }),
            clipId: string({
              description: 'Optional committed clip id; requires frame.',
            }),
            frame: int({
              description:
                'Optional non-negative safe-integer frame; clipId requires it, frame alone samples every clip, neither samples the rest pose.',
            }),
            animated: {
              type: 'boolean',
              description:
                'Requires saved cameraId plus clipId and frame: sample that camera camera-lane pose through the shared shot resolver, returning resolved matrices, seam evidence and moving-camera coverage.',
            },
            deliberateCrop: {
              type: 'boolean',
              description:
                'Declare clipped target edges in this check intentional; matching clipped compositions gain the deliberate-crop flag separately from occlusion.',
            },
          },
        },
      },
      focusIds: stringList({
        minItems: 1,
        maxItems: 16,
        description:
          'Optional 1-16 distinct stored part ids read before general sampling; focused nodes receive coverage or an explicit incomplete reason instead of being called isolated or defect-free. Unknown or group ids reject.',
      }),
      detailPairs: {
        type: 'array',
        minItems: 1,
        maxItems: 16,
        description:
          'Optional 1-16 explicit {detailId,supportId} part pairs measured as projected spans in the support face plane; overhang is a measurement (with tolerance), a gap is reported, and bounds alone never prove a defect.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['detailId', 'supportId'],
          description:
            'One detail-to-support pair; detailId and supportId must be distinct stored part ids.',
          properties: {
            detailId: string({
              description: 'Exact stored detail part id.',
            }),
            supportId: string({
              description: 'Exact stored support part id.',
            }),
          },
        },
      },
      candidates: candidateListSchema(
        'Optional 2-3 additive neutral alternatives compared read-only through previewBatch under shared framing/lighting; returns unlabeled image blocks in candidates[] order plus comparison metadata.',
      ),
      protectedIds: stringList({
        minItems: 1,
        maxItems: 16,
        description:
          '1-16 distinct stored part/group ids carried as declared brief intent into handoff (not independently verified).',
      }),
      acceptedViews: stringList({
        minItems: 1,
        maxItems: 9,
        description:
          '1-9 distinct brief view ids, view presets or saved camera ids carried into handoff; omitted derives from views/visibilityChecks/baseline.',
      }),
      finishIntent: string({
        maxLength: 512,
        description:
          'Bounded brief finish intent text carried into handoff; reserved surface work stays data.',
      }),
      reviewLimits: reviewLimitsSchema(),
      affectedIds: stringList({
        minItems: 1,
        maxItems: 12,
        description:
          '1-12 distinct stored ids changed by a structural edit; scopes neighbor review and finding routing within carried limits.',
      }),
    },
    examples: [{ baseRevision: 7 }],
  }
}

function reviewModelToolSchema() {
  return {
    review_model: {
      title: 'Review model measurements and findings',
      description:
        'Read-only review of geometry/contact/materials/parts. Text-only; includePreview adds preview; captureBaseline stores fixed-framing baselineId; compareTo requires matched matrices and compares IoU, visibility, counts, area, appearance, composition; visibilityChecks <=3 views/16 ids cover moving cameras/seams, crops, transparency, missing masks, coverage; focusIds/detailPairs warn span/overhang/coplanar; never edits.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: reviewModelSchema(),
    },
  }
}

function compactToolSchemas(commandTypes, exportSchema) {
  return {
    inspect_scene: {
      description:
        'Read-only scene inspection. Success returns TOON 4.4 text only (# TOON 4.4), no structuredContent. Prefer {query:{kind:"summary"}} for revision, identity and counts; use scoped parts/faces, weld-preview and query kinds from get_modeling_reference topic=query. inspect_object covers one object; review_model covers multi-check reviews. No arguments returns the full inspection. Works disconnected only for summary discovery via initialize/tools/list; scene calls need the app.',
      inputSchema: inspectSceneSchema(),
    },
    apply_edits: {
      description:
        'Validate and apply one revision-pinned canonical EditBatchRequest as one undoable batch. Prefer create_part, assemble, repeat, style_parts when advertised; apply_edits is the advanced fallback for all commands. Native validation rejects unknown fields, unsafe batches and stale revisions unchanged. Fetch get_modeling_reference topic=index, topic=command or topic=intent for fields, constraints and recipes.',
      inputSchema: applyEditsSchema(commandTypes),
    },
    render_scene: {
      description:
        'Read-only render of the committed project at a pinned baseRevision: one PNG image block plus structured {ok,revision,width,height}. Core camera, clip sampling, framing, preview, visiblePixelTargets/visiblePixelMasks (masks + composition evidence + baselineMetrics), animated saved-camera lanes and deliberateCropTargets fields are inline.',
      inputSchema: renderSceneSchema(),
    },
    export_scene: {
      description:
        'GIF: format gif, clipIds × cameraIds (up to 16 pairs), output individual/grid/both. Poll format gif + requestId, cancel or fetch artifactIndex and offset until nextOffset null. Default: bundled, model-only or animation-library GLB as an embedded blob resource with structured {ok,revision,filename,mediaType,byteLength}. Oversized deliveries poll by requestId.',
      inputSchema: exportSceneSchema(exportSchema),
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
        'Insert a picked native component. Optional animated:true includes node clips and nested rig bindings. parentGroupId attaches at a pivot. Poll with requestId.',
      inputSchema: {
        ...pendingPollSchema(),
        properties: {
          ...pendingPollSchema().properties,
          animated: { type: 'boolean' },
          parentGroupId: { type: 'string', minLength: 1 },
        },
      },
    },
    apply_generated_component: {
      description:
        'Apply a bounded local procedural artifact by short receipt. Explicitly select preflight/apply and create/regenerate; regenerate requires targetRootId. Arguments carry pins and receipt metadata only; payload bytes stay in private local staging.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['mode', 'operation', 'generation', 'baseRevision', 'artifactId', 'digest', 'compressedBytes', 'expiresAt'],
        properties: {
          mode: { type: 'string', enum: ['preflight', 'apply'] },
          operation: { type: 'string', enum: ['create', 'regenerate'] },
          generation: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque generation pin from inspect_scene.' },
          baseRevision: int({ description: 'Revision pin from inspect_scene.' }),
          artifactId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
          digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          compressedBytes: { type: 'integer', minimum: 1, maximum: 327680 },
          expiresAt: { type: 'integer', minimum: 0 },
          parentGroupId: { type: 'string', minLength: 1, maxLength: 128 },
          translation: { type: 'object', additionalProperties: false, required: ['x', 'y', 'z'], properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } } },
          targetRootId: { type: 'string', minLength: 1, maxLength: 128 },
        },
        examples: [{ mode: 'preflight', operation: 'create', generation: 'project#1.0.session.0', baseRevision: 7, artifactId: '0123456789abcdef0123456789abcdef', digest: 'a'.repeat(64), compressedBytes: 19000, expiresAt: 1893456000000 }],
      },
    },
    camera_view: {
      description: 'Show saved cameraId in desktop viewport, or null to restore. Transient.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['baseRevision', 'cameraId'],
        properties: {
          baseRevision: { type: 'integer', minimum: 0 },
          cameraId: { type: ['string', 'null'], minLength: 1 },
        },
        examples: [{ baseRevision: 7, cameraId: 'wide' }],
      },
    },
    bake_surface_normals: {
      description:
        'Project source geometry to tangent-space normal maps through the shared cancellable job path (start/status/cancel/commit); commit is one undoable edit. Default posePolicy strict rejects keyed lineage; explicit posePolicy "rigid-rest" allows one shared rigid animated ancestor chain, disables all removals and preserves clips/keys byte-for-byte. Compare ready candidates with render_scene bakeCandidateId.',
      inputSchema: bakeSchema(),
    },
    assign_normal_map: {
      description:
        'Assign a user-picked normal PNG to one named paint page textureId at a pinned revision, with optional channel/strength controls; pending/poll requestId supported and no path or bytes are accepted.',
      inputSchema: assignNormalMapSchema(),
    },
    get_modeling_reference: {
      description:
        'Offline modeling reference (works closed): topic=index pages commands, topic=command returns one schema/defaults, topic=primitives returns axes, topic=query inspection recipes, topic=examples validated batches, topic=intent typed profile-aware tool/command/query/recipe search with nextCall and cross-kind suggestions. Compact tools compile to these commands; apply_edits stays the advanced fallback.',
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
  const schemas = compactToolSchemas(commandTypes, fullCatalog.tools.find(tool => tool.name === 'export_scene')?.inputSchema)
  const compactOnly = compactOnlyToolSchemas(primitiveKinds)
  const inspectOnly = inspectObjectToolSchema()
  const reviewOnly = reviewModelToolSchema()
  const compactNames = new Set(Object.keys(schemas))
  const fullNames = new Set(fullCatalog.tools.map((tool) => tool.name))
  for (const name of compactNames) {
    if (!fullNames.has(name)) {
      throw new Error(`compact tool ${name} is not present in the full catalog`)
    }
  }
  for (const name of [
    ...Object.keys(compactOnly),
    ...Object.keys(inspectOnly),
    ...Object.keys(reviewOnly),
  ]) {
    if (fullNames.has(name)) {
      throw new Error(`compact-only tool ${name} collides with the full catalog`)
    }
  }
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
  for (const [name, override] of Object.entries(compactOnly)) {
    if (seen.has(name)) {
      throw new Error(`duplicate compact tool ${name}`)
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
  for (const tool of compactOnlyTools()) {
    if (seen.has(tool.name)) {
      throw new Error(`duplicate compact tool ${tool.name}`)
    }
    seen.add(tool.name)
    tools.push(JSON.parse(JSON.stringify(tool)))
  }
  for (const overrideMap of [inspectOnly, reviewOnly]) {
    for (const [name, override] of Object.entries(overrideMap)) {
      if (seen.has(name)) {
        throw new Error(`duplicate compact tool ${name}`)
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
  }
  return {
    serverName: fullCatalog.serverName,
    tools,
  }
}
