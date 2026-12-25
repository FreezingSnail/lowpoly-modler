import { spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

import publishedCatalog from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'
import {
  MAX_ARC_SEGMENTS as EDITOR_MAX_ARC_SEGMENTS,
  MAX_ARC_TUBE_SEGMENTS as EDITOR_MAX_ARC_TUBE_SEGMENTS,
  MAX_LATHE_PROFILE_POINTS as EDITOR_MAX_LATHE_PROFILE_POINTS,
  MAX_LATHE_SEGMENTS as EDITOR_MAX_LATHE_SEGMENTS,
  MIN_ARC_SEGMENTS as EDITOR_MIN_ARC_SEGMENTS,
  MIN_ARC_TUBE_SEGMENTS as EDITOR_MIN_ARC_TUBE_SEGMENTS,
  MIN_LATHE_PROFILE_POINTS as EDITOR_MIN_LATHE_PROFILE_POINTS,
  MIN_LATHE_SEGMENTS as EDITOR_MIN_LATHE_SEGMENTS,
  MAX_SWEEP_BEND_DEGREES as EDITOR_MAX_SWEEP_BEND_DEGREES,
  MAX_SWEEP_PATH_POINTS as EDITOR_MAX_SWEEP_PATH_POINTS,
  MAX_SWEEP_SECTION_POINTS as EDITOR_MAX_SWEEP_SECTION_POINTS,
  MIN_SWEEP_PATH_POINTS as EDITOR_MIN_SWEEP_PATH_POINTS,
  MIN_SWEEP_SECTION_POINTS as EDITOR_MIN_SWEEP_SECTION_POINTS,
  PRIMITIVE_KINDS,
  ROUND_PRIMITIVE_KINDS,
  ROUND_PRIMITIVE_SEGMENT_VALUES as EDITOR_ROUND_SEGMENTS,
} from '../editor/primitives'
import { SHARED_RIG_NAME_PATTERN } from '../editor/sharedRig'
import {
  BEVEL_SEGMENT_VALUES as EDITOR_BEVEL_SEGMENTS,
} from '../editor/bevelEdge'
import {
  CUT_FACE_MAX_FRACTION as EDITOR_CUT_MAX_FRACTION,
  CUT_FACE_MIN_FRACTION as EDITOR_CUT_MIN_FRACTION,
} from '../editor/cutFace'
import {
  ADD_PART_DECLARATION,
  BEVEL_EDGE_DECLARATION,
  BEVEL_EDGE_SEGMENT_VALUES,
  CAPTURE_SHARED_RIG_DECLARATION,
  CLOSE_LOOP_DECLARATION,
  CUT_FACE_DECLARATION,
  CUT_FACE_MAX_FRACTION,
  CREATE_ARC_DECLARATION,
  CUT_FACE_MIN_FRACTION,
  LATHE_PROFILE_DECLARATION,
  SWEEP_PROFILE_DECLARATION,
  RECOLOR_FACES_DECLARATION,
  PAINT_GRADIENT_DECLARATION,
  PAINT_STRIPES_DECLARATION,
  ASSIGN_MATERIAL_DECLARATION,
  CREATE_MATERIAL_DECLARATION,
  DELETE_MATERIAL_DECLARATION,
  DETACH_MATERIAL_DECLARATION,
  UPDATE_MATERIAL_DECLARATION,
  MAX_FACE_SELECTOR_IDS,
  MAX_GRADIENT_STOPS,
  MAX_MOVE_VERTICES,
  MOVE_VERTICES_DECLARATION,
  PULL_FACE_DECLARATION,
  INSET_FACE_DECLARATION,
  ALIGN_PARTS_DECLARATION,
  MAX_ALIGN_PARTS,
  SET_DIMENSIONS_DECLARATION,
  LOFT_PROFILE_DECLARATION,
  CREATE_PAINT_SHEET_DECLARATION,
  PROJECT_UV_DECLARATION,
  TRANSFORM_UV_DECLARATION,
  SET_SHEET_LAYOUT_DECLARATION,
  MAX_TRANSFORM_UV_SCALE,
  MAX_PROJECT_FACES,
  MAX_SHEET_DIMENSION,
  MAX_SHEET_PIXELS,
  MAX_STRIPE_COLORS,
  MAX_SWEEP_BEND_DEGREES,
  MAX_SWEEP_PATH_POINTS,
  MAX_SWEEP_SECTION_POINTS,
  MIN_SWEEP_PATH_POINTS,
  MIN_SWEEP_SECTION_POINTS,
  MAX_LATHE_PROFILE_POINTS,
  MAX_LATHE_SEGMENTS,
  MIN_LATHE_PROFILE_POINTS,
  MIN_LATHE_SEGMENTS,
  DRAW_FACE_SHAPE_DECLARATION,
  EDIT_BATCH_ENVELOPE_DECLARATION,
  GROUP_PARTS_DECLARATION,
  EDIT_BATCH_RUNTIME_ONLY_RULES,
  EDIT_COMMAND_DECLARATIONS,
  LINEAR_ARRAY_DECLARATION,
  MIRROR_GROUP_DECLARATION,
  RADIAL_ARRAY_DECLARATION,
  SCATTER_PARTS_DECLARATION,
  MAX_ARC_SEGMENTS,
  MAX_ARC_TUBE_SEGMENTS,
  MAX_EXPANSION_STEPS_PER_COMMAND,
  MIN_ARC_SEGMENTS,
  MIN_ARC_TUBE_SEGMENTS,
  MAX_SCATTER_EXCLUSIONS_PER_COMMAND,
  MAX_SCATTER_SEED,
  MAX_RESIZE_FACTOR,
  MIN_RESIZE_FACTOR,
  PRIMITIVE_KIND_VALUES,
  RESIZE_PART_DECLARATION,
  RIG_NAMESPACE_PATTERN_SOURCE,
  ROUND_PRIMITIVE_KIND_VALUES,
  ROUND_PRIMITIVE_SEGMENT_VALUES,
  SET_EDGE_LENGTH_DECLARATION,
  SET_FACE_SHADING_DECLARATION,
  SIMPLIFY_PARTS_DECLARATION,
  SET_PRIMITIVE_SEGMENTS_DECLARATION,
  SET_GROUP_PIVOT_DECLARATION,
  SET_KEY_DECLARATION,
  SLICE_COMMAND_DECLARATIONS,
  TRANSFORM_PART_DECLARATION,
  TRANSFORM_PARTS_DECLARATION,
  WELD_PARTS_DECLARATION,
  buildGeneratedApplyEditsSchema,
  buildGeneratedApplyEditsSlice,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'

type JsonObject = Record<string, unknown>

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const generatorPath = join(repoRoot, 'scripts/generate-edit-batch-schema.mjs')
const artifactPath = join(
  repoRoot,
  'src-tauri/crates/modler-mcp/schema/apply-edits.generated.json',
)
const catalogPath = join(
  repoRoot,
  'src-tauri/crates/modler-mcp/schema/scene-tools.schema.json',
)
const compactCatalogPath = join(
  repoRoot,
  'src-tauri/crates/modler-mcp/schema/compact-tools.schema.json',
)
const tempDirs: string[] = []

function object(value: unknown, label = 'value'): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as JsonObject
}

function generatedSchema(): JsonObject {
  return object(buildGeneratedApplyEditsSchema().inputSchema, 'inputSchema')
}

function generatedDefs(): JsonObject {
  return object(generatedSchema().$defs, '$defs')
}

function publishedApplySchema(): JsonObject {
  const catalog = object(publishedCatalog as unknown, 'catalog')
  const tools = catalog.tools as JsonObject[]
  const apply = tools.find((tool) => tool.name === 'apply_edits')
  if (!apply) throw new Error('missing apply_edits tool')
  return object(apply.inputSchema, 'apply_edits.inputSchema')
}

function runGenerator(args: string[]) {
  return spawnSync(process.execPath, [generatorPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('generated MCP apply_edits schema', () => {
  it('matches the checked-in artifact byte for byte', () => {
    const expected = `${JSON.stringify(buildGeneratedApplyEditsSchema(), null, 2)}\n`
    expect(readFileSync(artifactPath, 'utf8')).toBe(expected)
    // The lowpoly-modler-7iz.7 slice builder name remains as an alias.
    expect(buildGeneratedApplyEditsSlice()).toEqual(
      buildGeneratedApplyEditsSchema(),
    )
  })

  it('generates identical output twice and passes the drift check', () => {
    const first = runGenerator(['--stdout'])
    const second = runGenerator(['--stdout'])
    expect(first.status, first.stderr).toBe(0)
    expect(second.status, second.stderr).toBe(0)
    expect(first.stdout).toBe(second.stdout)
    expect(first.stdout).toBe(readFileSync(artifactPath, 'utf8'))

    const checked = runGenerator(['--check'])
    expect(checked.status, checked.stderr).toBe(0)
    expect(checked.stdout).toContain('current')
  })

  it('catches a stale artifact with the refresh command', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lowpoly-modler-schema-'))
    tempDirs.push(dir)
    const stalePath = join(dir, 'stale.generated.json')
    writeFileSync(stalePath, '{"stale":true}\n')

    const result = runGenerator(['--check', '--file', stalePath])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('stale')
    expect(result.stderr).toContain('npm run mcp:schema:generate')

    // Regenerating into a fresh path twice is stable and matches the artifact.
    const freshPath = join(dir, 'fresh.generated.json')
    expect(runGenerator(['--file', freshPath]).status).toBe(0)
    const once = readFileSync(freshPath, 'utf8')
    expect(runGenerator(['--file', freshPath]).status).toBe(0)
    expect(readFileSync(freshPath, 'utf8')).toBe(once)
    expect(once).toBe(readFileSync(artifactPath, 'utf8'))
    expect(runGenerator(['--check', '--file', freshPath]).status).toBe(0)
  })

  it('splices the generated schema into the published catalog deterministically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lowpoly-modler-catalog-'))
    tempDirs.push(dir)
    const tempCatalog = join(dir, 'scene-tools.schema.json')
    writeFileSync(tempCatalog, readFileSync(catalogPath, 'utf8'))

    // Splicing an already-current catalog is a byte-stable no-op, twice.
    expect(runGenerator(['--catalog', tempCatalog]).status).toBe(0)
    const once = readFileSync(tempCatalog, 'utf8')
    expect(runGenerator(['--catalog', tempCatalog]).status).toBe(0)
    expect(readFileSync(tempCatalog, 'utf8')).toBe(once)
    expect(once).toBe(readFileSync(catalogPath, 'utf8'))
    expect(
      runGenerator(['--check', '--catalog', tempCatalog]).status,
    ).toBe(0)

    // A catalog whose apply schema region was edited fails the drift check.
    // Mutate the first maxItems inside the apply_edits region specifically:
    // earlier tools in the catalog also carry `"maxItems": 64`.
    const applyStart = once.indexOf('"name": "apply_edits"')
    expect(applyStart).toBeGreaterThan(-1)
    const mutated =
      once.slice(0, applyStart) +
      once.slice(applyStart).replace('"maxItems": 64', '"maxItems": 63')
    writeFileSync(tempCatalog, mutated)
    const checked = runGenerator(['--check', '--catalog', tempCatalog])
    expect(checked.status).toBe(1)
    expect(checked.stderr).toContain('catalog')
    expect(checked.stderr).toContain('npm run mcp:schema:generate')
  })

  it('publishes a deterministic compact catalog without nested $ref/oneOf', () => {
    const compact = JSON.parse(readFileSync(compactCatalogPath, 'utf8')) as {
      serverName: string
      tools: Array<{
        name: string
        description: string
        annotations: unknown
        inputSchema: Record<string, unknown>
        title?: string
      }>
    }
    const full = publishedCatalog as unknown as {
      serverName: string
      tools: Array<{
        name: string
        description: string
        annotations: unknown
        inputSchema: Record<string, unknown>
        title?: string
      }>
    }
    expect(compact.serverName).toBe(full.serverName)
    expect(full.tools).toHaveLength(15)
    expect(compact.tools.map((tool) => tool.name)).toEqual([
      ...full.tools.map((tool) => tool.name),
      'create_part',
      'repeat',
      'assemble',
      'style_parts',
      'build_assembly',
      'render_preview',
      'inspect_object',
      'review_model',
    ])
    expect(readFileSync(compactCatalogPath, 'utf8')).toBe(
      `${JSON.stringify(compact, null, 2)}\n`,
    )

    function assertNoCombinators(value: unknown, path: string): void {
      if (Array.isArray(value)) {
        value.forEach((entry, index) =>
          assertNoCombinators(entry, `${path}[${index}]`),
        )
        return
      }
      if (typeof value !== 'object' || value === null) return
      for (const forbidden of ['$ref', 'oneOf', 'anyOf', '$defs']) {
        expect(value, `${path} must not use ${forbidden}`).not.toHaveProperty(
          forbidden,
        )
      }
      for (const [key, child] of Object.entries(value)) {
        assertNoCombinators(child, `${path}.${key}`)
      }
    }

    full.tools.forEach((fullTool, index) => {
      const tool = compact.tools[index]
      expect(tool.name).toBe(fullTool.name)
      expect(tool.title).toBe(fullTool.title)
      expect(tool.annotations).toEqual(fullTool.annotations)
      expect(tool.description.length).toBeLessThan(fullTool.description.length)
      assertNoCombinators(tool.inputSchema, tool.name)
      expect(tool.inputSchema.type).toBe('object')
      const examples = tool.inputSchema.examples as unknown[]
      expect(examples).toHaveLength(1)
      expect(typeof examples[0]).toBe('object')
    })
    const compactRenderScene = compact.tools.find(
      (tool) => tool.name === 'render_scene',
    )!
    const compactRenderSceneProperties =
      compactRenderScene.inputSchema.properties as Record<string, unknown>
    expect(compactRenderSceneProperties).not.toHaveProperty('cells')
    expect(
      Object.keys(compactRenderSceneProperties).filter(
        (key) => key === 'clipId',
      ),
    ).toEqual(['clipId'])
    const compactRenderPreview = compact.tools.find(
      (tool) => tool.name === 'render_preview',
    )!
    expect(
      (
        compactRenderPreview.inputSchema.properties as Record<string, unknown>
      ).cells,
    ).toBeDefined()
    const inspectObject = compact.tools.find(
      (tool) => tool.name === 'inspect_object',
    )!
    expect(inspectObject.name).toBe('inspect_object')
    expect(inspectObject.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(inspectObject.description.length).toBeLessThanOrEqual(420)
    assertNoCombinators(inspectObject.inputSchema, inspectObject.name)
    expect(inspectObject.inputSchema.type).toBe('object')
    expect(inspectObject.inputSchema.required).toBeUndefined()
    expect(inspectObject.inputSchema.examples).toEqual([
      { nodeId: 'part-1' },
    ])

    const reviewModel = compact.tools.at(-1)!
    expect(reviewModel.name).toBe('review_model')
    expect(reviewModel.title).toBe('Review model measurements and findings')
    expect(reviewModel.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(reviewModel.description.length).toBeLessThanOrEqual(420)
    expect(reviewModel.description).toContain('focusIds')
    expect(reviewModel.description).toContain('detailPairs')
    expect(reviewModel.description).toContain('captureBaseline')
    expect(reviewModel.description).toContain('compareTo')
    assertNoCombinators(reviewModel.inputSchema, reviewModel.name)
    expect(reviewModel.inputSchema.type).toBe('object')
    expect(reviewModel.inputSchema.additionalProperties).toBe(false)
    expect(reviewModel.inputSchema.required).toEqual(['baseRevision'])
    expect(
      Object.keys(reviewModel.inputSchema.properties as Record<string, unknown>),
    ).toEqual([
      'baseRevision',
      'captureBaseline',
      'compareTo',
      'includePreview',
      'views',
      'gapTolerance',
      'nearGap',
      'target',
      'visibilityChecks',
      'focusIds',
      'detailPairs',
      'candidates',
      'protectedIds',
      'acceptedViews',
      'finishIntent',
      'reviewLimits',
      'affectedIds',
    ])
    expect(reviewModel.inputSchema.examples).toEqual([{ baseRevision: 7 }])
    const reviewProps = object(reviewModel.inputSchema.properties)
    expect(object(reviewProps.focusIds).maxItems).toBe(16)
    expect(object(reviewProps.detailPairs).maxItems).toBe(16)
    expect(object(reviewProps.candidates)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: 3,
    })
    expect(object(reviewProps.candidates).items).toMatchObject({
      required: ['id', 'previewBatch'],
      additionalProperties: false,
    })
    expect(object(reviewProps.protectedIds).maxItems).toBe(16)
    expect(object(reviewProps.acceptedViews).maxItems).toBe(9)
    expect(object(reviewProps.finishIntent).maxLength).toBe(512)
    expect(
      object(object(object(reviewProps.reviewLimits).properties).maxReviewRounds)
        .maximum,
    ).toBe(8)
    expect(object(reviewProps.affectedIds).maxItems).toBe(12)

    const renderPreview = compact.tools.find(
      (tool) => tool.name === 'render_preview',
    )!
    const previewProps = object(renderPreview.inputSchema.properties)
    expect(object(previewProps.candidates)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: 3,
    })
    expect(
      object(
        object(object(object(reviewProps.detailPairs).items).properties)
          .detailId,
      ),
    ).toBeDefined()
    expect(
      object(
        object(object(object(reviewProps.detailPairs).items).properties)
          .supportId,
      ),
    ).toBeDefined()

    const createPart = compact.tools.find(
      (tool) => tool.name === 'create_part',
    )!
    expect(createPart.title).toBe('Create a primitive part with dimensions')
    expect(createPart.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    })
    assertNoCombinators(createPart.inputSchema, 'create_part')
    expect(createPart.inputSchema.type).toBe('object')
    expect(createPart.inputSchema.additionalProperties).toBe(false)
    expect(createPart.inputSchema.required).toEqual([
      'baseRevision',
      'partId',
      'primitive',
      'dimensions',
    ])
    const createProps = createPart.inputSchema.properties as Record<
      string,
      any
    >
    expect(createProps.dimensions.required).toBeUndefined()
    expect(createProps.dimensions.minProperties).toBe(1)
    expect(createProps.dimensions.properties.x.exclusiveMinimum).toBe(0)
    expect(createProps.rotationOrder.enum).toEqual([
      'XYZ',
      'XZY',
      'YXZ',
      'YZX',
      'ZXY',
      'ZYX',
    ])
    expect(createProps.color.pattern).toContain('#')
    expect(createProps.placement.required).toEqual(['relativeTo'])
    expect(createProps.placement.properties.side.enum).toEqual([
      'on-top',
      'on-bottom',
      'on-front',
      'on-back',
      'on-left',
      'on-right',
    ])
    expect(createPart.inputSchema.examples as unknown[]).toHaveLength(1)
    expect((createPart.inputSchema.examples as any[])[0]).toMatchObject({
      partId: 'crate-1',
      primitive: 'box',
      rotationOrder: 'XYZ',
    })

    const repeat = compact.tools.find((tool) => tool.name === 'repeat')!
    expect(repeat.title).toBe('Repeat a part or group as a row, ring or mirror')
    expect(repeat.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    })
    assertNoCombinators(repeat.inputSchema, 'repeat')
    expect(repeat.inputSchema.type).toBe('object')
    expect(repeat.inputSchema.additionalProperties).toBe(false)
    expect(repeat.inputSchema.required).toEqual([
      'baseRevision',
      'kind',
      'idPrefix',
    ])
    const repeatProps = repeat.inputSchema.properties as Record<string, any>
    expect(repeatProps.kind.enum).toEqual(['linear', 'radial', 'mirror'])
    expect(repeatProps.axis.enum).toEqual(['x', 'y', 'z'])
    expect(repeatProps.count.minimum).toBe(1)
    expect(repeatProps.count.maximum).toBe(256)
    expect(repeatProps.sweepDegrees.minimum).toBe(-360)
    expect(repeatProps.sweepDegrees.maximum).toBe(360)
    expect(repeatProps.offset.required).toEqual(['x', 'y', 'z'])
    expect(repeatProps.pivot.required).toEqual(['x', 'y', 'z'])
    expect(repeat.inputSchema.examples as unknown[]).toHaveLength(1)
    expect((repeat.inputSchema.examples as any[])[0]).toMatchObject({
      kind: 'linear',
      partId: 'post-1',
      count: 4,
      idPrefix: 'posts',
    })

    const assemble = compact.tools.find((tool) => tool.name === 'assemble')!
    expect(assemble.title).toBe(
      'Place, attach, span, connect or mirror parts',
    )
    expect(assemble.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    })
    assertNoCombinators(assemble.inputSchema, 'assemble')
    expect(assemble.inputSchema.additionalProperties).toBe(false)
    expect(assemble.inputSchema.required).toEqual(['baseRevision'])
    const assembleProps = assemble.inputSchema.properties as Record<
      string,
      any
    >
    expect(assembleProps.mode.enum).toEqual([
      'placement',
      'attach',
      'fit',
      'connect',
      'mirror',
    ])
    expect(assembleProps.placement.required).toEqual(['relativeTo'])
    expect(assembleProps.placement.properties.face).toBeDefined()
    expect(assembleProps.axis.enum).toEqual([
      'x',
      'y',
      'z',
      '-x',
      '-y',
      '-z',
    ])
    expect(assemble.inputSchema.examples as unknown[]).toHaveLength(1)
    expect((assemble.inputSchema.examples as any[])[0]).toMatchObject({
      partId: 'cap-1',
      placement: { relativeTo: 'building-1', face: 'top', gap: 0.25 },
    })

    const buildAssembly = compact.tools.find(
      (tool) => tool.name === 'build_assembly',
    )!
    expect(buildAssembly.title).toBe(
      'Build a multi-part assembly in one atomic batch',
    )
    expect(buildAssembly.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    })
    expect(buildAssembly.description.length).toBeLessThanOrEqual(420)
    assertNoCombinators(buildAssembly.inputSchema, 'build_assembly')
    expect(buildAssembly.inputSchema.type).toBe('object')
    expect(buildAssembly.inputSchema.additionalProperties).toBe(false)
    expect(buildAssembly.inputSchema.required).toEqual([
      'baseRevision',
      'steps',
    ])
    const assemblyProps = buildAssembly.inputSchema.properties as Record<
      string,
      any
    >
    for (const field of ['baseRevision', 'preflight', 'palette', 'steps']) {
      expect(assemblyProps[field], `build_assembly missing ${field}`).toBeDefined()
    }
    expect(assemblyProps.palette.additionalProperties.pattern).toContain('#')
    expect(assemblyProps.steps.minItems).toBe(1)
    expect(assemblyProps.steps.maxItems).toBe(64)
    expect(assemblyProps.steps.items.required).toEqual(['op'])
    expect(assemblyProps.steps.items.properties.op.enum).toEqual([
      'group',
      'create_part',
      'assemble',
      'repeat',
      'style',
    ])
    for (const field of [
      'groupId',
      'partId',
      'primitive',
      'dimensions',
      'placement',
      'mode',
      'colorRef',
      'style',
      'materialId',
    ]) {
      expect(
        assemblyProps.steps.items.properties[field],
        `build_assembly step missing ${field}`,
      ).toBeDefined()
    }
    expect(buildAssembly.inputSchema.examples).toEqual([
      expect.objectContaining({
        baseRevision: 0,
        preflight: true,
        steps: expect.arrayContaining([
          expect.objectContaining({ op: 'group', groupId: 'kiosk' }),
        ]),
      }),
    ])

    const apply = compact.tools.find((tool) => tool.name === 'apply_edits')!
    const commands = apply.inputSchema.properties as Record<string, any>
    expect(commands.commands.items.properties.type.enum).toHaveLength(168)
    expect(commands.commands.items.properties.type.enum).toContain(
      'create-shape',
    )
    expect(apply.inputSchema.required).toEqual([
      'dslVersion',
      'baseRevision',
    ])
    expect(commands.chunks.maxItems).toBe(4)

    const dir = mkdtempSync(join(tmpdir(), 'lowpoly-modler-compact-'))
    tempDirs.push(dir)
    const tempCompact = join(dir, 'compact-tools.schema.json')
    expect(runGenerator(['--compact', tempCompact]).status).toBe(0)
    const generated = readFileSync(tempCompact, 'utf8')
    expect(generated).toBe(readFileSync(compactCatalogPath, 'utf8'))

    writeFileSync(tempCompact, generated.replace('"lowpoly-modler"', '"changed"'))
    const checked = runGenerator(['--check', '--compact', tempCompact])
    expect(checked.status).toBe(1)
    expect(checked.stderr).toContain('compact')
    expect(checked.stderr).toContain('npm run mcp:schema:generate')
  })

  it('is the full published apply schema, envelope and all 180 defs', () => {    const schema = generatedSchema()
    const advertised = publishedApplySchema()

    // The published catalog's apply_edits.inputSchema is exactly the
    // generated schema (deep equality; object key order is not semantic).
    expect(advertised).toEqual(schema)
    expect(schema.required).toEqual(EDIT_BATCH_ENVELOPE_DECLARATION.required)
    expect(schema.additionalProperties).toBe(false)

    const schemaProperties = object(schema.properties, 'properties')
    const schemaCommands = object(schemaProperties.commands, 'commands')
    expect(schemaCommands.minItems).toBe(
      EDIT_BATCH_ENVELOPE_DECLARATION.minCommands,
    )
    expect(schemaCommands.maxItems).toBe(
      EDIT_BATCH_ENVELOPE_DECLARATION.maxCommands,
    )
    const schemaRefs = (
      object(schemaCommands.items, 'items').oneOf as JsonObject[]
    ).map((entry) => entry.$ref)
    expect(schemaRefs).toEqual(
      EDIT_COMMAND_DECLARATIONS.map((decl) => `#/$defs/${decl.schemaName}`),
    )
    // 12 shared defs + 168 command defs, in declaration order after the shared set.
    expect(Object.keys(generatedDefs())).toEqual([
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
      ...EDIT_COMMAND_DECLARATIONS.map((decl) => decl.schemaName),
    ])
  })

  it('is driven by the same declarations the runtime validator consumes', () => {
    expect(EDIT_COMMAND_DECLARATIONS.map((decl) => decl.type)).toEqual([
      'add-part',
      'transform-part',
      'create-group',
      'reparent-node',
      'transform-group',
      'set-world-transform',
      'rotate-group',
      'rotate-node',
      'look-at',
      'offset-along-axis',
      'fit-between',
      'attach-to-node',
      'place-on-face',
      'distribute-along-axis',
      'rotate-around-point',
      'align-axis',
      'resize-part',
      'set-part',
      'set-pivot',
      'delete-part',
      'duplicate-part',
      'fill-face',
      'create-clip',
      'update-clip',
      'delete-clip',
      'set-key',
      'move-key',
      'delete-key',
      'set-property-key',
      'replace-property-keys',
      'delete-property-key',
      'delete-property-track',
      'create-lamp',
      'patch-lamp',
      'attach-lamp',
      'aim-lamp',
      'convert-legacy-light',
      'delete-lamp',
      'make-face-paintable',
      'draw-face-shape',
      'set-group-pivot',
      'capture-shared-rig',
      'clear-shared-rig',
      'bind-skin',
      'set-skin-weights',
      'bind-procedural-chain',
      'transfer-weights',
      'replace-component',
      'exchange-weighted-module',
      'close-loop',
      'repeat-node-tracks',
      'set-edge-length',
      'set-face-shading',
      'cut-face',
      'bevel-edge',
      'transform-parts',
      'group-parts',
      'weld-parts',
      'linear-array',
      'radial-array',
      'radial-group-array',
      'mirror-group',
      'scatter-parts',
      'create-arc',
      'lathe-profile',
      'sweep-profile',
      'recolor-faces',
      'remap-solid-palette',
      'paint-gradient',
      'paint-stripes',
      'create-material',
      'update-material',
      'delete-material',
      'assign-material',
      'detach-material',
      'animate-rotation',
      'animate-orbit',
      'animate-oscillate',
      'animate-pulse',
      'simplify-parts',
      'pack-parts',
      'set-primitive-segments',
      'move-vertices',
      'pull-face',
      'inset-face',
      'align-parts',
      'set-dimensions',
      'loft-profile',
      'create-paint-sheet',
      'set-metadata',
      'project-uv',
      'transform-uv',
      'set-asset-profile',
      'set-sheet-layout',
      'create-socket',
      'save-camera',
      'set-presentation',
      'draw-face-shapes',
      'paint-pattern',
      'industrial-panels',
      'duplicate-group',
      'instance-group',
      'make-unique',
      'refresh-instances',
      'set-instance-material-override',
      'set-instance-paint-override',
      'clear-instance-paint-override',
      'allocate-face-region',
      'randomize-vertices',
      'taper-part',
      'bend-part',
      'twist-part',
      'shear-part',
      'smooth-part',
      'displace-part',
      'subdivide-part',
      'shell-part',
      'conform-part',
      'bridge-loops',
      'connect-points',
      'distribute-details',
      'extrude-profile',
      'panelize-quad',
      'wrap-around',
      'add-mesh',
      'create-shape',
      'update-annular-recipe',
      'update-longitudinal-loft',
      'bake-recipe',
      'update-radial-assembly',
      'create-surface',
      'create-paired-control-surfaces',
      'delete-group',
      'bulk-edit-parts',
      'detail-preset',
      'snap-sockets',
      'generate-height-from-paint',
      'draw-height-shape',
      'set-relief-strength',
      'set-relief-enabled',
      'remove-relief',
      'set-camera-key',
      'replace-camera-keys',
      'move-camera-key',
      'delete-camera-key',
      'bind-camera',
      'detach-camera',
      'remap-clip-time',
      'create-bezier-route',
      'modify-bezier-route',
      'delete-bezier-route',
      'create-path-constraint',
      'modify-path-constraint',
      'delete-path-constraint',
      'create-camera-rig',
      'modify-camera-rig',
      'delete-camera-rig',
      'bake-camera-rig',
      'bake-path-constraints',
      'apply-art-profile',
      'create-supported-aperture',
      'bind-curved-armor',
      'reflow-curved-armor',
      'detach-curved-armor',
      'pin-curved-armor',
      'set-animation-layer-muted',
      'bake-animation-layers',
      'set-scalar-curve-handle',
    ])
    expect(SLICE_COMMAND_DECLARATIONS).toEqual(EDIT_COMMAND_DECLARATIONS)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(RESIZE_PART_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(TRANSFORM_PART_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(DRAW_FACE_SHAPE_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(ADD_PART_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SET_KEY_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SET_GROUP_PIVOT_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(CAPTURE_SHARED_RIG_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(CLOSE_LOOP_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SET_EDGE_LENGTH_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SET_FACE_SHADING_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(CUT_FACE_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(BEVEL_EDGE_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(TRANSFORM_PARTS_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(GROUP_PARTS_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(WELD_PARTS_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(LINEAR_ARRAY_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(RADIAL_ARRAY_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(MIRROR_GROUP_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SCATTER_PARTS_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(CREATE_ARC_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(LATHE_PROFILE_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SWEEP_PROFILE_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(RECOLOR_FACES_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(PAINT_GRADIENT_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(PAINT_STRIPES_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(CREATE_MATERIAL_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(UPDATE_MATERIAL_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(DELETE_MATERIAL_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(ASSIGN_MATERIAL_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(DETACH_MATERIAL_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SIMPLIFY_PARTS_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SET_PRIMITIVE_SEGMENTS_DECLARATION)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(MOVE_VERTICES_DECLARATION)
    const moveVerticesSchema = object(
      generatedDefs().moveVertices,
      'moveVertices',
    )
    expect(moveVerticesSchema.required).toEqual([
      'type',
      'partId',
      'vertexIds',
      'delta',
    ])
    expect(object(object(moveVerticesSchema.properties).type).const).toBe(
      'move-vertices',
    )
    expect(object(object(moveVerticesSchema.properties).vertexIds)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: MAX_MOVE_VERTICES,
    })
    expect(object(object(object(moveVerticesSchema.properties).vertexIds).items).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(moveVerticesSchema.properties).delta).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(EDIT_COMMAND_DECLARATIONS).toContain(PULL_FACE_DECLARATION)
    const pullFaceSchema = object(generatedDefs().pullFace, 'pullFace')
    expect(pullFaceSchema.required).toEqual([
      'type',
      'partId',
      'faceId',
      'distance',
    ])
    expect(object(object(pullFaceSchema.properties).type).const).toBe(
      'pull-face',
    )
    expect(object(object(pullFaceSchema.properties).faceId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(pullFaceSchema.properties).distance).type).toBe(
      'number',
    )
    expect(EDIT_COMMAND_DECLARATIONS).toContain(INSET_FACE_DECLARATION)
    const insetFaceSchema = object(generatedDefs().insetFace, 'insetFace')
    expect(insetFaceSchema.required).toEqual(['type', 'partId', 'faceId'])
    expect(object(object(insetFaceSchema.properties).type).const).toBe(
      'inset-face',
    )
    expect(object(object(insetFaceSchema.properties).faceId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(Object.keys(object(insetFaceSchema.properties)).sort()).toEqual([
      'faceId',
      'partId',
      'type',
    ])
    expect(EDIT_COMMAND_DECLARATIONS).toContain(ALIGN_PARTS_DECLARATION)
    const alignPartsSchema = object(generatedDefs().alignParts, 'alignParts')
    expect(alignPartsSchema.required).toEqual([
      'type',
      'partIds',
      'anchorId',
      'axis',
    ])
    expect(object(object(alignPartsSchema.properties).type).const).toBe(
      'align-parts',
    )
    expect(object(object(alignPartsSchema.properties).partIds)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: MAX_ALIGN_PARTS,
    })
    expect(object(object(alignPartsSchema.properties).axis).enum).toEqual([
      'x',
      'y',
      'z',
    ])
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SET_DIMENSIONS_DECLARATION)
    const setDimensionsSchema = object(
      generatedDefs().setDimensions,
      'setDimensions',
    )
    expect(setDimensionsSchema.required).toEqual([
      'type',
      'partId',
      'dimensions',
    ])
    expect(object(object(setDimensionsSchema.properties).type).const).toBe(
      'set-dimensions',
    )
    const dimensionsSchema = object(
      object(setDimensionsSchema.properties).dimensions,
      'dimensions',
    )
    expect(dimensionsSchema.additionalProperties).toBe(false)
    expect(dimensionsSchema.anyOf).toEqual([
      { required: ['x'] },
      { required: ['y'] },
      { required: ['z'] },
    ])
    expect(object(object(dimensionsSchema.properties).x)).toMatchObject({
      type: 'number',
      exclusiveMinimum: 0,
    })
    expect(EDIT_COMMAND_DECLARATIONS).toContain(LOFT_PROFILE_DECLARATION)
    const loftSchema = object(generatedDefs().loftProfile, 'loftProfile')
    expect(loftSchema.required).toEqual(['type', 'position', 'stations'])
    expect(object(object(loftSchema.properties).type).const).toBe(
      'loft-profile',
    )
    const stationsSchema = object(
      object(loftSchema.properties).stations,
      'stations',
    )
    expect(stationsSchema).toMatchObject({ type: 'array', minItems: 2, maxItems: 32 })
    const stationItems = object(stationsSchema.items, 'stations.items')
    // S02/S03: each station is exactly one of the legacy {z, points},
    // parametric {at, width, ...} or outline {at, shape, ...} variant
    // (runtime rejects mixes).
    const stationVariants = stationItems.anyOf as Array<Record<string, unknown>>
    expect(stationVariants).toHaveLength(3)
    const legacyStation = object(stationVariants[0], 'stations.items[0]')
    expect(legacyStation.required).toEqual(['z', 'points'])
    expect(object(object(legacyStation.properties).points)).toMatchObject({
      type: 'array',
      minItems: 3,
      maxItems: 32,
    })
    const parametricStation = object(stationVariants[1], 'stations.items[1]')
    expect(parametricStation.required).toEqual(['at', 'width'])
    expect(object(object(parametricStation.properties).shape)).toMatchObject({
      enum: ['ellipse', 'superellipse'],
    })
    // S03: outline variant + explicit cap fields.
    const outlineStation = object(stationVariants[2], 'stations.items[2]')
    expect(outlineStation.required).toEqual(['at', 'shape'])
    expect(object(object(outlineStation.properties).shape)).toMatchObject({
      enum: ['custom', 'rounded-rectangle'],
    })
    expect(object(object(outlineStation.properties).points)).toMatchObject({
      type: 'array',
      minItems: 3,
      maxItems: 32,
    })
    expect(object(object(outlineStation.properties).cornerRadii)).toMatchObject({
      type: 'array',
      minItems: 4,
      maxItems: 4,
    })
    expect(object(object(loftSchema.properties).profileMode)).toMatchObject({
      enum: ['parametric', 'outline'],
    })
    for (const capField of ['capStart', 'capEnd'] as const) {
      const capSchema = object(object(loftSchema.properties)[capField], capField)
      const capVariants = capSchema.anyOf as Array<Record<string, unknown>>
      expect(capVariants).toHaveLength(3)
      expect(object(capVariants[0])).toMatchObject({ enum: ['flat', 'open'] })
      const roundCap = object(capVariants[1], `${capField}.round`)
      expect(roundCap.required).toEqual(['type', 'depth', 'steps'])
      expect(object(object(roundCap.properties).type)).toMatchObject({ const: 'round' })
      expect(object(object(roundCap.properties).steps)).toMatchObject({
        type: 'integer',
        minimum: 2,
        maximum: 8,
      })
      const pointCap = object(capVariants[2], `${capField}.point`)
      expect(pointCap.required).toEqual(['type', 'depth'])
      expect(object(object(pointCap.properties).type)).toMatchObject({ const: 'point' })
    }
    expect(object(object(loftSchema.properties).segments)).toMatchObject({
      type: 'integer',
      minimum: 3,
      maximum: 32,
    })
    expect(object(object(loftSchema.properties).interpolation)).toMatchObject({
      enum: ['linear', 'smooth', 'catmull-rom', 'bezier'],
    })
    const subdivisionsSchema = object(
      object(loftSchema.properties).subdivisions,
      'subdivisions',
    )
    expect(Array.isArray(subdivisionsSchema.anyOf)).toBe(true)
    expect(subdivisionsSchema.anyOf).toHaveLength(2)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(CREATE_PAINT_SHEET_DECLARATION)
    const sheetSchema = object(generatedDefs().createPaintSheet, 'createPaintSheet')
    expect(sheetSchema.required).toEqual([
      'type',
      'textureId',
      'name',
      'partId',
      'faceId',
      'width',
      'height',
      'background',
    ])
    expect(object(object(sheetSchema.properties).type).const).toBe(
      'create-paint-sheet',
    )
    expect(object(object(sheetSchema.properties).width)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_SHEET_DIMENSION,
    })
    expect(MAX_SHEET_PIXELS).toBe(8388608)
    expect(EDIT_COMMAND_DECLARATIONS).toContain(PROJECT_UV_DECLARATION)
    const projectUvSchema = object(generatedDefs().projectUv, 'projectUv')
    expect(projectUvSchema.required).toEqual([
      'type',
      'partId',
      'faceIds',
      'textureId',
      'plane',
      'rect',
    ])
    expect(object(object(projectUvSchema.properties).type).const).toBe(
      'project-uv',
    )
    expect(object(object(projectUvSchema.properties).faceIds)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: MAX_PROJECT_FACES,
    })
    expect(object(object(projectUvSchema.properties).plane).enum).toEqual([
      'XY',
      'XZ',
      'ZY',
    ])
    const rectSchema = object(object(projectUvSchema.properties).rect, 'rect')
    expect(rectSchema.required).toEqual(['x', 'y', 'width', 'height'])
    expect(object(object(rectSchema.properties).width)).toMatchObject({
      type: 'integer',
      minimum: 1,
    })
    expect(EDIT_COMMAND_DECLARATIONS).toContain(TRANSFORM_UV_DECLARATION)
    const transformUvSchema = object(
      generatedDefs().transformUv,
      'transformUv',
    )
    expect(transformUvSchema.required).toEqual([
      'type',
      'partId',
      'faceIds',
      'pivotPx',
      'scale',
      'quarterTurns',
      'offsetPx',
    ])
    expect(object(object(transformUvSchema.properties).type).const).toBe(
      'transform-uv',
    )
    expect(object(object(transformUvSchema.properties).scale)).toMatchObject({
      type: 'object',
    })
    expect(
      object(object(object(transformUvSchema.properties).scale).properties).x,
    ).toMatchObject({
      type: 'number',
      exclusiveMinimum: 0,
      maximum: MAX_TRANSFORM_UV_SCALE,
    })
    expect(
      object(object(transformUvSchema.properties).offsetPx).type,
    ).toBe('object')
    expect(EDIT_COMMAND_DECLARATIONS).toContain(SET_SHEET_LAYOUT_DECLARATION)
    const setSheetLayoutSchema = object(
      generatedDefs().setSheetLayout,
      'setSheetLayout',
    )
    expect(setSheetLayoutSchema.required).toEqual([
      'type',
      'textureId',
      'regions',
      'locked',
    ])
    expect(object(object(setSheetLayoutSchema.properties).type).const).toBe(
      'set-sheet-layout',
    )
    expect(object(object(setSheetLayoutSchema.properties).regions)).toMatchObject({
      type: 'array',
      maxItems: 64,
    })
    const setPrimitiveSegmentsSchema = object(
      generatedDefs().setPrimitiveSegments,
      'setPrimitiveSegments',
    )
    expect(setPrimitiveSegmentsSchema.required).toEqual([
      'type',
      'segments',
      'previewRevision',
    ])
    expect(object(object(setPrimitiveSegmentsSchema.properties).type).const).toBe(
      'set-primitive-segments',
    )
    expect(object(object(setPrimitiveSegmentsSchema.properties).segments).enum).toEqual([
      8, 16, 32,
    ])
    expect(object(object(setPrimitiveSegmentsSchema.properties).previewRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    const simplifyPartsSchema = object(
      generatedDefs().simplifyParts,
      'simplifyParts',
    )
    expect(simplifyPartsSchema.required).toEqual(['type', 'previewRevision'])
    expect(object(object(simplifyPartsSchema.properties).type).const).toBe(
      'simplify-parts',
    )
    expect(object(object(simplifyPartsSchema.properties).previewRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(object(simplifyPartsSchema.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(simplifyPartsSchema.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(simplifyPartsSchema.properties).includeDescendants).type).toBe(
      'boolean',
    )
    const createMaterialSchema = object(
      generatedDefs().createMaterial,
      'createMaterial',
    )
    expect(createMaterialSchema.required).toEqual(['type', 'materialId', 'name', 'color'])
    expect(object(object(createMaterialSchema.properties).materialId).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(createMaterialSchema.properties).color).$ref).toBe(
      '#/$defs/color',
    )
    const assignMaterialSchema = object(
      generatedDefs().assignMaterial,
      'assignMaterial',
    )
    expect(assignMaterialSchema.required).toEqual(['type', 'selector', 'materialId'])
    expect(object(object(assignMaterialSchema.properties).materialId).$ref).toBe(
      '#/$defs/referenceId',
    )
    const recolorSchema = object(generatedDefs().recolorFaces, 'recolorFaces')
    expect(recolorSchema.required).toEqual(['type', 'selector', 'color'])
    expect(object(object(recolorSchema.properties).type).const).toBe('recolor-faces')
    expect(object(object(recolorSchema.properties).color).$ref).toBe('#/$defs/color')
    const selectorSchema = object(object(recolorSchema.properties).selector, 'selector')
    expect(selectorSchema.type).toBe('object')
    expect(selectorSchema.additionalProperties).toBe(false)
    const selectorProps = object(selectorSchema.properties, 'selector.properties')
    expect(object(selectorProps.faceIds)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: MAX_FACE_SELECTOR_IDS,
    })
    expect(object(selectorProps.faceIds).items).toMatchObject({ $ref: '#/$defs/referenceId' })
    expect(object(selectorProps.includeDescendants)).toMatchObject({ type: 'boolean' })
    const rangeSchema = object(selectorProps.faceIndexRange, 'faceIndexRange')
    expect(rangeSchema.required).toEqual(['start'])
    expect(rangeSchema.additionalProperties).toBe(false)
    expect(object(object(rangeSchema.properties).start)).toMatchObject({
      type: 'integer',
      minimum: 0,
    })
    const orientationSchema = object(selectorProps.orientation, 'orientation')
    expect(orientationSchema.required).toEqual(['axis', 'sign'])
    expect(object(object(orientationSchema.properties).axis).enum).toEqual(['x', 'y', 'z'])
    expect(object(object(orientationSchema.properties).sign).enum).toEqual([
      'positive',
      'negative',
    ])
    expect(recolorSchema.description).toContain('face-selector-too-large')
    expect(recolorSchema.description).toContain('fill-face')
    const gradientSchema = object(generatedDefs().paintGradient, 'paintGradient')
    expect(gradientSchema.required).toEqual(['type', 'selector', 'direction', 'stops'])
    expect(object(object(gradientSchema.properties).type).const).toBe('paint-gradient')
    expect(object(object(gradientSchema.properties).direction).$ref).toBe('#/$defs/vec3')
    const stopsSchema = object(object(gradientSchema.properties).stops)
    expect(stopsSchema).toMatchObject({ type: 'array', minItems: 2, maxItems: MAX_GRADIENT_STOPS })
    const stopItem = object(stopsSchema.items)
    expect(stopItem.required).toEqual(['offset', 'color'])
    expect(stopItem.additionalProperties).toBe(false)
    expect(object(object(stopItem.properties).offset)).toMatchObject({ type: 'number', minimum: 0, maximum: 1 })
    expect(object(object(stopItem.properties).color).$ref).toBe('#/$defs/color')
    expect(String(gradientSchema.description)).toContain('per part')
    const stripesSchema = object(generatedDefs().paintStripes, 'paintStripes')
    expect(stripesSchema.required).toEqual(['type', 'selector', 'direction', 'colors', 'period'])
    expect(object(object(stripesSchema.properties).type).const).toBe('paint-stripes')
    const paletteSchema = object(object(stripesSchema.properties).colors)
    expect(paletteSchema).toMatchObject({ type: 'array', minItems: 2, maxItems: MAX_STRIPE_COLORS })
    expect(object(paletteSchema.items).$ref).toBe('#/$defs/color')
    expect(object(object(stripesSchema.properties).period)).toMatchObject({ type: 'number', minimum: 0, maximum: 1 })
    expect(String(stripesSchema.description)).toContain('floor((u+phase)/period)')
    expect(MAX_SWEEP_PATH_POINTS).toBe(EDITOR_MAX_SWEEP_PATH_POINTS)
    expect(MAX_SWEEP_SECTION_POINTS).toBe(EDITOR_MAX_SWEEP_SECTION_POINTS)
    expect(MIN_SWEEP_PATH_POINTS).toBe(EDITOR_MIN_SWEEP_PATH_POINTS)
    expect(MIN_SWEEP_SECTION_POINTS).toBe(EDITOR_MIN_SWEEP_SECTION_POINTS)
    expect(MAX_SWEEP_BEND_DEGREES).toBe(EDITOR_MAX_SWEEP_BEND_DEGREES)
    const sweepSchema = object(generatedDefs().sweepProfile, 'sweepProfile')
    expect(sweepSchema.required).toEqual([
      'type',
      'position',
      'path',
      'section',
    ])
    expect(object(object(sweepSchema.properties).path)).toMatchObject({
      type: 'array',
      minItems: MIN_SWEEP_PATH_POINTS,
      maxItems: MAX_SWEEP_PATH_POINTS,
    })
    expect(object(object(sweepSchema.properties).section)).toMatchObject({
      type: 'array',
      minItems: MIN_SWEEP_SECTION_POINTS,
      maxItems: MAX_SWEEP_SECTION_POINTS,
    })
    expect(sweepSchema.description).toContain('expansion-budget-exceeded')
    expect(sweepSchema.description).toContain('parallel-transport')
    expect(MAX_LATHE_SEGMENTS).toBe(EDITOR_MAX_LATHE_SEGMENTS)
    expect(MAX_LATHE_PROFILE_POINTS).toBe(EDITOR_MAX_LATHE_PROFILE_POINTS)
    expect(MIN_LATHE_SEGMENTS).toBe(EDITOR_MIN_LATHE_SEGMENTS)
    expect(MIN_LATHE_PROFILE_POINTS).toBe(EDITOR_MIN_LATHE_PROFILE_POINTS)
    const latheSchema = object(generatedDefs().latheProfile, 'latheProfile')
    expect(latheSchema.required).toEqual([
      'type',
      'position',
      'profile',
      'segments',
    ])
    expect(object(object(latheSchema.properties).segments)).toMatchObject({
      type: 'integer',
      minimum: MIN_LATHE_SEGMENTS,
      maximum: MAX_LATHE_SEGMENTS,
    })
    expect(object(object(latheSchema.properties).profile)).toMatchObject({
      type: 'array',
      minItems: MIN_LATHE_PROFILE_POINTS,
      maxItems: MAX_LATHE_PROFILE_POINTS,
    })
    expect(latheSchema.description).toContain('expansion-budget-exceeded')
    expect(latheSchema.description).toContain('seam')
    expect(MAX_ARC_SEGMENTS).toBe(EDITOR_MAX_ARC_SEGMENTS)
    expect(MAX_ARC_TUBE_SEGMENTS).toBe(EDITOR_MAX_ARC_TUBE_SEGMENTS)
    expect(MIN_ARC_SEGMENTS).toBe(EDITOR_MIN_ARC_SEGMENTS)
    expect(MIN_ARC_TUBE_SEGMENTS).toBe(EDITOR_MIN_ARC_TUBE_SEGMENTS)
    const createArcSchema = object(generatedDefs().createArc, 'createArc')
    expect(createArcSchema.required).toEqual([
      'type',
      'position',
      'radius',
      'tubeRadius',
      'spanDegrees',
      'arcSegments',
      'tubeSegments',
    ])
    expect(object(object(createArcSchema.properties).arcSegments)).toMatchObject({
      type: 'integer',
      minimum: MIN_ARC_SEGMENTS,
      maximum: MAX_ARC_SEGMENTS,
    })
    expect(object(object(createArcSchema.properties).tubeSegments)).toMatchObject({
      type: 'integer',
      minimum: MIN_ARC_TUBE_SEGMENTS,
      maximum: MAX_ARC_TUBE_SEGMENTS,
    })
    expect(createArcSchema.description).toContain('expansion-budget-exceeded')
    expect(createArcSchema.description).toContain('seam')
    const scatterSchema = object(generatedDefs().scatterParts, 'scatterParts')
    expect(scatterSchema.required).toEqual([
      'type',
      'partId',
      'idPrefix',
      'seed',
      'bounds',
      'count',
    ])
    expect(object(object(scatterSchema.properties).seed)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: MAX_SCATTER_SEED,
    })
    expect(object(object(object(scatterSchema.properties).bounds).properties).min).toMatchObject({
      $ref: '#/$defs/vec3',
    })
    expect(object(object(scatterSchema.properties).count)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
    })
    expect(object(object(scatterSchema.properties).exclusions)).toMatchObject({
      type: 'array',
      maxItems: MAX_SCATTER_EXCLUSIONS_PER_COMMAND,
    })
    expect(scatterSchema.description).toContain('mulberry32')
    expect(scatterSchema.description).toContain('scatter-placement-failed')
    const countField = LINEAR_ARRAY_DECLARATION.fields.find(
      (field) => field.name === 'count',
    )
    expect(countField?.minimum).toBe(1)
    expect(countField?.maximum).toBe(MAX_EXPANSION_STEPS_PER_COMMAND)
    const linearArraySchema = object(generatedDefs().linearArray, 'linearArray')
    expect(object(object(linearArraySchema.properties).count)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
    })
    expect(linearArraySchema.required).toEqual([
      'type',
      'partId',
      'offset',
      'count',
      'idPrefix',
    ])
    // The dependency-free cut range and bevel segment copies stay pinned to
    // the editor operation constants.
    expect(CUT_FACE_MIN_FRACTION).toBe(EDITOR_CUT_MIN_FRACTION)
    expect(CUT_FACE_MAX_FRACTION).toBe(EDITOR_CUT_MAX_FRACTION)
    expect([...BEVEL_EDGE_SEGMENT_VALUES]).toEqual([...EDITOR_BEVEL_SEGMENTS])
    // The dependency-free rig namespace pattern stays pinned to the
    // editor's shared-rig name grammar.
    expect(RIG_NAMESPACE_PATTERN_SOURCE).toBe(SHARED_RIG_NAME_PATTERN.source)
    // The dependency-free declaration copy of the primitive kinds stays
    // pinned to the editor's canonical list.
    expect([...PRIMITIVE_KIND_VALUES]).toEqual([...PRIMITIVE_KINDS])
    expect(
      ADD_PART_DECLARATION.fields.find((field) => field.name === 'primitive')
        ?.values,
    ).toEqual(PRIMITIVE_KIND_VALUES)
    // The dependency-free segments copy stays pinned to the editor presets
    // and to the round primitives that accept it.
    expect([...ROUND_PRIMITIVE_SEGMENT_VALUES]).toEqual([
      ...EDITOR_ROUND_SEGMENTS,
    ])
    expect([...ROUND_PRIMITIVE_KIND_VALUES]).toEqual([
      ...ROUND_PRIMITIVE_KINDS,
    ])
    const segmentsField = ADD_PART_DECLARATION.fields.find(
      (field) => field.name === 'segments',
    )
    expect(segmentsField?.required).toBe(false)
    expect(segmentsField?.values).toEqual([8, 16, 32])
    const addPartSchema = object(generatedDefs().addPart, 'addPart')
    expect(object(object(addPartSchema.properties).segments).enum).toEqual([
      8, 16, 32,
    ])
    expect(addPartSchema.required).toEqual(['type', 'primitive', 'position'])

    const factor = RESIZE_PART_DECLARATION.fields.find(
      (field) => field.name === 'factor',
    )
    expect(factor?.minimum).toBe(MIN_RESIZE_FACTOR)
    expect(factor?.maximum).toBe(MAX_RESIZE_FACTOR)
    const resizeSchema = object(generatedDefs().resizePart, 'resizePart')
    expect(object(object(resizeSchema.properties).factor)).toMatchObject({
      type: 'number',
      minimum: MIN_RESIZE_FACTOR,
      maximum: MAX_RESIZE_FACTOR,
    })
    expect(resizeSchema.required).toEqual([
      'type',
      'partId',
      'axis',
      'factor',
    ])
  })

  it('describes one representative of every command family the editor validator accepts', () => {
    const batch = {
      dslVersion: 1,
      baseRevision: 7,
      label: 'generated full-batch demo',
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 1, z: 0 },
          name: 'Sign',
          baseColor: [200, 200, 200, 255],
          parentGroupId: null,
        },
        {
          type: 'transform-part',
          partId: 'part-sign',
          position: { x: 1, y: 2, z: 3 },
        },
        {
          type: 'create-group',
          groupId: 'group-sign',
          name: 'Signs',
          position: { x: 0, y: 0, z: 0 },
        },
        { type: 'reparent-node', nodeId: 'part-sign', parentGroupId: null },
        {
          type: 'transform-group',
          groupId: 'group-sign',
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        { type: 'resize-part', partId: 'part-sign', axis: 'y', factor: 1.5 },
        { type: 'set-part', partId: 'part-sign', name: 'Sign 2' },
        {
          type: 'set-pivot',
          partId: 'part-sign',
          pivot: { x: 0, y: 0, z: 0 },
        },
        { type: 'delete-part', partId: 'part-wall' },
        {
          type: 'duplicate-part',
          partId: 'part-sign',
          newPartId: 'part-sign-copy',
          mirrorAxis: 'x',
        },
        {
          type: 'fill-face',
          faceId: 'part-sign-face-front',
          color: [255, 255, 255, 255],
        },
        {
          type: 'create-clip',
          clipId: 'clip-wave',
          name: 'Wave',
          endFrame: 48,
          loop: true,
        },
        { type: 'update-clip', clipId: 'clip-wave', name: 'Wave 2' },
        { type: 'delete-clip', clipId: 'clip-wave' },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
        {
          type: 'move-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 12,
        },
        {
          type: 'delete-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 12,
        },
        {
          type: 'animate-rotation',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          axis: 'y',
          turns: -1.5,
          startFrame: 0,
          endFrame: 48,
          phaseDegrees: 30,
          onConflict: 'overwrite',
        },
        {
          type: 'animate-orbit',
          clipId: 'clip-wave',
          nodeIds: ['part-sign', 'part-wall'],
          axis: 'y',
          pivot: { x: 0, y: 0, z: 0 },
          cycles: 1,
          startFrame: 0,
          endFrame: 48,
          phaseCycles: 0.25,
          staggerCycles: 0.5,
          alignRotation: false,
          onConflict: 'overwrite',
        },
        {
          type: 'animate-oscillate',
          clipId: 'clip-wave',
          nodeIds: ['part-sign'],
          direction: { x: 0, y: 2, z: 0 },
          amplitude: 0.5,
          cycles: 2,
          startFrame: 0,
          endFrame: 48,
        },
        {
          type: 'animate-pulse',
          clipId: 'clip-wave',
          nodeIds: ['part-sign'],
          amplitude: 0.25,
          cycles: -1,
          startFrame: 0,
          endFrame: 48,
          staggerCycles: 0.125,
        },
        { type: 'make-face-paintable', faceId: 'part-sign-face-front' },
        {
          type: 'draw-face-shape',
          faceId: 'part-sign-face-front',
          kind: 'filled-rectangle',
          start: { x: 0, y: 0 },
          end: { x: 4, y: 4 },
          color: [255, 0, 0, 255],
        },
        {
          type: 'draw-face-shape',
          faceId: 'part-sign-face-front',
          kind: 'line',
          start: { x: 0.25, y: 0 },
          end: { x: 0.75, y: 1 },
          color: [0, 0, 0, 255],
          space: 'face',
        },
        {
          type: 'set-group-pivot',
          groupId: 'group-sign',
          pivot: { x: 0, y: 0.25, z: 0 },
        },
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-sign',
          exportNamespace: 'sign_rig',
          replace: true,
        },
        { type: 'clear-shared-rig' },
        { type: 'bind-skin', partId: 'part-sign', rows: [{ vertexId: 'vertex-sign-a', influences: [{ bindingName: 'root', weight: 1 }] }] },
        { type: 'set-skin-weights', partId: 'part-sign', operationId: 'op-weights', mode: 'rigid', bindingName: 'root', vertexIds: ['vertex-sign-a'] },
        { type: 'bind-procedural-chain', partId: 'part-sign' },
        { type: 'transfer-weights', sourcePartId: 'part-sign', targetPartId: 'part-planet', maxDistance: 1, minNormalDot: -1 },
        { type: 'replace-component', slotId: 'slot-sign', sourceRootId: 'group-sign' },
        { type: 'exchange-weighted-module', slotId: 'slot-sign', sourceRootId: 'group-sign', componentId: 'comp-1' },
        { type: 'close-loop', clipId: 'clip-wave' },
        { type: 'repeat-node-tracks', sourceClipId: 'clip-wave', clipId: 'clip-long', cycles: 4, nodeIds: ['part-planet'] },
        {
          type: 'set-edge-length',
          partId: 'part-awning',
          vertexIds: ['vertex-awning-left', 'vertex-awning-right'],
          length: 1.5,
        },
        {
          type: 'set-face-shading',
          partId: 'part-awning',
          smoothShading: true,
          faceIds: ['face-awning-top'],
        },
        {
          type: 'cut-face',
          partId: 'part-sign',
          faceId: 'face-sign-front',
          direction: 0,
          fraction: 0.5,
        },
        {
          type: 'bevel-edge',
          partId: 'part-box',
          vertexIds: ['vertex-box-a', 'vertex-box-b'],
          width: 0.1,
          segments: 2,
        },
        {
          type: 'transform-parts',
          partIds: ['part-sign', 'part-wall'],
          translation: { x: 0.5, y: 0, z: -1 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1.5, y: 1, z: 1 },
        },
        {
          type: 'group-parts',
          partIds: ['part-sign', 'part-wall'],
          groupId: 'group-pair',
          name: 'Pair',
        },
        {
          type: 'weld-parts',
          partIds: ['part-seat-base', 'part-seat-back'],
          destinationId: 'part-seat-base',
        },
        {
          type: 'linear-array',
          partId: 'part-sign',
          offset: { x: 1.5, y: 0, z: 0 },
          count: 80,
          idPrefix: 'tile-row',
        },
        {
          type: 'radial-array',
          partId: 'part-sign',
          axis: 'y',
          pivot: { x: 0, y: 0, z: 0 },
          sweepDegrees: 360,
          count: 16,
          idPrefix: 'panel-ring',
        },
        {
          type: 'radial-group-array',
          groupId: 'group-sign',
          axis: 'y',
          pivot: { x: 0, y: 0, z: 0 },
          sweepDegrees: 360,
          count: 4,
          idPrefix: 'ring-cluster',
        },
        {
          type: 'mirror-group',
          groupId: 'group-sign',
          axis: 'x',
          idPrefix: 'mir',
        },
        {
          type: 'scatter-parts',
          partId: 'part-sign',
          idPrefix: 'debris-field',
          seed: 7,
          bounds: {
            min: { x: -20, y: -20, z: -20 },
            max: { x: 20, y: 20, z: 20 },
          },
          count: 80,
          rotationDegrees: { min: 0, max: 360 },
          scaleRange: { min: 0.5, max: 1.5 },
          exclusions: [
            {
              min: { x: -5, y: -5, z: -5 },
              max: { x: 5, y: 5, z: 5 },
            },
          ],
        },
        {
          type: 'create-arc',
          position: { x: 0, y: 0, z: 0 },
          radius: 2,
          tubeRadius: 0.5,
          spanDegrees: 270,
          arcSegments: 6,
          tubeSegments: 8,
          caps: true,
          smoothShading: true,
        },
        {
          type: 'lathe-profile',
          position: { x: 0, y: 0, z: 0 },
          profile: [
            { radius: 0, height: -1 },
            { radius: 2, height: -1 },
            { radius: 2, height: 0 },
            { radius: 1, height: 0 },
            { radius: 1, height: 1 },
            { radius: 0, height: 1 },
          ],
          segments: 8,
          closed: true,
          smoothShading: true,
        },
        {
          type: 'sweep-profile',
          position: { x: 0, y: 0, z: 0 },
          path: [
            { x: 0, y: 0, z: 0 },
            { x: 2, y: 0, z: 0 },
            { x: 2, y: 0, z: 2 },
          ],
          section: [
            { x: -0.5, y: -0.5 },
            { x: 0.5, y: -0.5 },
            { x: 0.5, y: 0.5 },
            { x: -0.5, y: 0.5 },
          ],
          caps: true,
          smoothShading: true,
        },
        {
          type: 'recolor-faces',
          selector: {
            groupId: 'g-demo',
            includeDescendants: true,
            faceIndexRange: { start: 0, end: 3 },
            orientation: { axis: 'y', sign: 'positive' },
          },
          color: [200, 100, 50, 255],
        },
        {
          type: 'remap-solid-palette',
          selector: { partId: 'part-planet' },
          mappings: [{ from: [31, 35, 43, 255], to: [60, 66, 75, 255] }],
        },
        {
          type: 'paint-gradient',
          selector: { partId: 'part-planet' },
          direction: { x: 0, y: 1, z: 0 },
          stops: [
            { offset: 0, color: [10, 10, 40, 255] },
            { offset: 1, color: [255, 200, 80, 255] },
          ],
        },
        {
          type: 'paint-stripes',
          selector: { partId: 'part-ring' },
          direction: { x: 1, y: 0, z: 0 },
          colors: [[255, 0, 0, 255], [0, 0, 255, 255]],
          period: 0.25,
          phase: 0.125,
        },
        {
          type: 'create-material',
          materialId: 'mat-demo',
          name: 'Demo Red',
          color: [200, 30, 90, 255],
        },
        {
          type: 'assign-material',
          selector: { groupId: 'g-demo', includeDescendants: true },
          materialId: 'mat-demo',
        },
        {
          type: 'update-material',
          materialId: 'mat-demo',
          name: 'Demo Crimson',
          color: [190, 20, 80, 255],
        },
        {
          type: 'detach-material',
          selector: { partId: 'part-ring' },
        },
        {
          type: 'delete-material',
          materialId: 'mat-demo',
        },
        {
          type: 'simplify-parts',
          groupId: 'group-sign',
          includeDescendants: true,
          previewRevision: 7,
        },
        {
          type: 'pack-parts',
          groupId: 'group-sign',
          includeDescendants: true,
          previewRevision: 7,
        },
        {
          type: 'set-primitive-segments',
          groupId: 'group-sign',
          includeDescendants: true,
          segments: 8,
          previewRevision: 7,
        },
        {
          type: 'move-vertices',
          partId: 'part-wall',
          vertexIds: ['vertex-wall-2', 'vertex-wall-3'],
          delta: { x: 0, y: 0.5, z: 0.25 },
        },
        {
          type: 'pull-face',
          partId: 'part-wall',
          faceId: 'face-wall-front',
          distance: 0.5,
        },
        {
          type: 'inset-face',
          partId: 'part-wall',
          faceId: 'face-wall-front',
        },
        {
          type: 'align-parts',
          partIds: ['part-wall', 'part-sign'],
          anchorId: 'part-sign',
          axis: 'y',
        },
        {
          type: 'set-dimensions',
          partId: 'wheel-0',
          dimensions: { x: 0.5, y: 2, z: 2 },
        },
        {
          type: 'loft-profile',
          position: { x: 0, y: 0, z: 0 },
          stations: [
            {
              z: 0,
              points: [
                { x: -2, y: -1.5 },
                { x: 2, y: -1.5 },
                { x: 2, y: 1.5 },
                { x: -2, y: 1.5 },
              ],
            },
            {
              z: 2,
              points: [
                { x: -1.5, y: -1 },
                { x: 1.5, y: -1 },
                { x: 1.5, y: 1 },
                { x: -1.5, y: 1 },
              ],
            },
          ],
        },
        {
          type: 'create-paint-sheet',
          textureId: 'sheet-cabinet',
          name: 'Cabinet Sheet',
          partId: 'part-wall',
          faceId: 'face-wall-front',
          width: 1024,
          height: 512,
          background: [32, 64, 128, 255],
        },
        {
          type: 'set-metadata',
          nodeId: 'wheel-0',
          extras: { steering: true, position: [1, 2, 3] },
        },
        {
          type: 'project-uv',
          partId: 'part-wall',
          faceIds: ['face-wall-front', 'face-wall-back'],
          textureId: 'sheet-cabinet',
          plane: 'XY',
          rect: { x: 0, y: 0, width: 512, height: 256 },
          flipV: true,
        },
        {
          type: 'transform-uv',
          partId: 'part-wall',
          faceIds: ['face-wall-front'],
          pivotPx: { x: 256, y: 128 },
          scale: { x: 1.5, y: 0.5 },
          quarterTurns: 1,
          offsetPx: { x: 2, y: -3 },
        },
        {
          type: 'set-asset-profile',
          rootGroupId: 'vehicle-root',
          assetId: 'vehicle.camper',
          family: 'vehicle',
          units: 'meters',
          up: '+Y',
          forward: '+X',
          right: '+Z',
          origin: { position: [0, 0, 0], label: 'ground-center' },
        },
        {
          type: 'set-sheet-layout',
          textureId: 'sheet-cabinet',
          regions: [
            { name: 'front', x: 0, y: 0, width: 100, height: 80 },
            { name: 'back', x: 120, y: 0, width: 100, height: 80 },
          ],
          locked: true,
        },
        {
          type: 'create-socket',
          parentGroupId: 'vehicle-root',
          groupId: 'socket-rear-wing',
          name: 'rear-wing-datum',
          role: 'placement',
          position: { x: 0, y: 1.6, z: -2.2 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          spanM: 1.2,
        },
        {
          type: 'set-world-transform',
          nodeId: 'part-sign',
          position: { x: 1, y: 2, z: 3 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
        {
          type: 'rotate-group',
          groupId: 'group-sign',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 45,
        },
        {
          type: 'rotate-node',
          nodeId: 'part-sign',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 45,
        },
        {
          type: 'look-at',
          nodeId: 'part-sign',
          forward: { x: 1, y: 0, z: 0 },
          targetNodeId: 'part-wall',
        },
        {
          type: 'offset-along-axis',
          nodeId: 'part-sign',
          axis: { x: 1, y: 0, z: 0 },
          distance: 1.5,
        },
        {
          type: 'fit-between',
          nodeId: 'part-sign',
          axis: { x: 0, y: 1, z: 0 },
          from: { x: -3, y: 0, z: -4 },
          to: { x: 3, y: 0, z: 4 },
        },
        {
          type: 'attach-to-node',
          nodeId: 'part-sign',
          parentGroupId: 'group-sign',
          offset: { x: 1, y: 0, z: 0 },
        },
        {
          type: 'place-on-face',
          nodeId: 'part-sign',
          faceRef: { partId: 'part-wall', name: 'top' },
          axis: { x: 0, y: -1, z: 0 },
          gap: 0.25,
        },
        {
          type: 'distribute-along-axis',
          nodeIds: ['part-sign', 'part-wall'],
          from: { x: 0, y: 0, z: 0 },
          to: { x: 4, y: 0, z: 0 },
        },
        {
          type: 'rotate-around-point',
          nodeId: 'part-sign',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 90,
          center: { x: 5, y: 0, z: 0 },
        },
        {
          type: 'align-axis',
          nodeId: 'part-sign',
          axis: { x: 0, y: 1, z: 0 },
          target: { x: 0, y: -1, z: 0 },
        },
        {
          type: 'save-camera',
          cameraId: 'camera-front',
          name: 'Front',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
        {
          type: 'set-presentation',
          background: [0, 0, 0],
          ditheredLighting: false,
          antialias: false,
        },
        {
          type: 'draw-face-shapes',
          faceId: 'part-sign-face-front',
          shapes: [
            {
              kind: 'filled-rectangle',
              space: 'face',
              start: { x: 0.1, y: 0.1 },
              end: { x: 0.5, y: 0.5 },
              color: [255, 255, 255, 255],
            },
          ],
        },
        {
          type: 'paint-pattern',
          selector: { faceIds: ['face-a', 'face-b'] },
          pattern: 'window-grid',
          color: [240, 200, 60, 255],
          columns: 2,
          rows: 2,
        },
        {
          type: 'industrial-panels',
          selector: { faceIds: ['face-a', 'face-b'] },
          seed: 42,
          density: 0.5,
          palette: [
            [255, 0, 0, 255],
            [0, 220, 0, 255],
            [0, 0, 255, 255],
          ],
          pitch: 8,
        },
        {
          type: 'duplicate-group',
          groupId: 'vehicle-root',
          idPrefix: 'dup',
        },
        {
          type: 'instance-group',
          groupId: 'vehicle-root',
          placements: [{ id: 'stamp-1', position: { x: 0, y: 0, z: 0 } }],
        },
        {
          type: 'make-unique',
          copyRootId: 'vehicle-root',
        },
        {
          type: 'refresh-instances',
          copyRootId: 'vehicle-root',
        },
        {
          type: 'set-instance-material-override',
          copyRootId: 'vehicle-root',
          sourceMaterialId: 'mat-wall',
          replacementMaterialId: 'mat-wall',
        },
        {
          type: 'set-instance-paint-override',
          copyRootId: 'vehicle-root',
          faceIds: ['face-wall-front'],
        },
        {
          type: 'clear-instance-paint-override',
          copyRootId: 'vehicle-root',
          faceIds: ['face-wall-front'],
        },
        {
          type: 'allocate-face-region',
          textureId: 'sheet-strip-rep',
          name: 'Strip Rep',
          partId: 'part-wall',
          faceId: 'face-wall-front',
          width: 128,
          height: 16,
          background: [32, 64, 128, 255],
        },
        {
          type: 'randomize-vertices',
          partId: 'part-wall',
          seed: 42,
          amplitudes: { x: 0.1, y: 0.05, z: 0.02 },
        },
        {
          type: 'taper-part',
          partId: 'part-wall',
          axis: 'z',
          startFactor: 1,
          endFactor: 0.5,
        },
        {
          type: 'bend-part',
          partId: 'part-wall',
          axis: 'z',
          transverseAxis: 'x',
          angleDegrees: 45,
        },
        {
          type: 'twist-part',
          partId: 'part-wall',
          axis: 'z',
          angleDegrees: 45,
        },
        {
          type: 'shear-part',
          partId: 'part-wall',
          axis: 'z',
          transverseAxis: 'x',
          factor: 0.5,
        },
        {
          type: 'smooth-part',
          partId: 'part-wall',
          iterations: 2,
          strength: 0.5,
        },
        {
          type: 'displace-part',
          partId: 'part-wall',
          seed: 42,
          amplitude: 0.25,
        },
        {
          type: 'subdivide-part',
          partId: 'part-wall',
          axis: 'z',
          segments: 8,
        },
        {
          type: 'shell-part',
          partId: 'part-wall',
          thickness: 0.25,
        },
        {
          type: 'conform-part',
          partId: 'part-wall',
          targetPartId: 'part-floor',
          axis: 'z',
          direction: -1,
          maxDistance: 5,
        },
        {
          type: 'bridge-loops',
          partId: 'part-wall',
          loopA: ['v0', 'v1', 'v2'],
          loopB: ['v3', 'v4', 'v5'],
        },
        {
          type: 'connect-points',
          primitive: 'box',
          from: { x: 0, y: 0, z: 0 },
          to: { x: 1, y: 1, z: 1 },
          size: 0.1,
        },
        {
          type: 'extrude-profile',
          position: { x: 0, y: 0, z: 0 },
          outline: [
            { x: 0, y: 0 },
            { x: 2, y: 0.3 },
            { x: 3, y: 1 },
            { x: 1, y: 1.6 },
            { x: -0.5, y: 0.8 },
          ],
          offset: { x: 0, y: 0, z: 2 },
        },
        {
          type: 'panelize-quad',
          partId: 'part-wall',
          faceId: 'face-wall-front',
          groupId: 'panels-rep',
          rows: 2,
          columns: 3,
          gap: 0.25,
          thickness: 0.1,
        },
        {
          type: 'distribute-details',
          partId: 'part-wall',
          idPrefix: 'dist',
          faceIds: ['face-wall-front'],
          seed: 42,
          count: 4,
        },
        {
          type: 'detail-preset',
          preset: 'vent',
          groupId: 'detail-group',
          idPrefix: 'detail',
          faceIds: ['face-wall-front'],
          seed: 42,
          density: 0.25,
          clearance: 0.1,
          maxCount: 8,
          scale: 1,
          keepOuts: [
            { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
          ],
        },
        {
          type: 'wrap-around',
          detailPartId: 'part-wall',
          cylinderPartId: 'part-wall',
          idPrefix: 'wrap',
          startAngleDegrees: 0,
          sweepDegrees: 360,
        },
        {
          type: 'add-mesh',
          position: { x: 0, y: 0, z: 0 },
          vertices: [
            [0, 0, 0],
            [2, 0, 0],
            [2, 1, 0],
          ],
          faces: [{ indices: [0, 1, 2] }],
        },
        {
          type: 'create-shape',
          position: { x: 0, y: 0, z: 0 },
          shape: 'superellipsoid',
          width: 2,
          height: 3,
          depth: 4,
          latitudeExponent: 0.5,
          longitudeExponent: 2,
          segments: 8,
          rings: 6,
          smoothShading: true,
        },
        {
          type: 'update-annular-recipe',
          partId: 'part-annular',
          innerRadius: 1,
          outerRadius: 3,
          height: 1,
          spanDegrees: 360,
          segments: 8,
        },
        {
          type: 'update-longitudinal-loft',
          partId: 'part-loft',
          stations: [
            { at: -10, width: 12, height: 6 },
            { at: 0, width: 18, height: 8 },
            { at: 10, width: 8, height: 4 },
          ],
          smoothShading: true,
        },
        {
          type: 'bake-recipe',
          partId: 'part-annular',
        },
        {
          type: 'update-radial-assembly',
          sourceGroupId: 'district',
          count: 24,
          radius: 12,
        },
        {
          type: 'create-surface',
          position: { x: 0, y: 0, z: 0 },
          points: [
            [
              [0, 0, 0],
              [1, 0, 0],
              [2, 0, 0],
            ],
            [
              [0, 1, 1],
              [1, 1, 1],
              [2, 1, 1],
            ],
          ],
          uSegments: 2,
          vSegments: 4,
          wrapV: false,
          interpolation: 'catmull-rom',
          smoothShading: true,
        },
        {
          type: 'create-paired-control-surfaces',
          hullPartId: 'part-loft',
          station: 0.5,
          offset: { x: 1, y: 0, z: 0 },
          mirrorAxis: 'x',
          mountingBasis: { x: 0, y: 0, z: 0, w: 1 },
          idPrefix: 'paired-foils',
          points: [
            [
              [0, 0, 0],
              [0, 0.6, 0],
            ],
            [
              [2, 0.2, 0],
              [2, 0.6, 0],
            ],
          ],
          uSegments: 2,
          vSegments: 2,
          smoothShading: true,
        },
        {
          type: 'bulk-edit-parts',
          scope: {
            groupId: 'district',
            includeDescendants: true,
            nameFilter: { kind: 'contains', value: 'Vent' },
          },
          previewRevision: 1,
          baseColor: [32, 40, 48, 255],
          materialId: 'material-vent',
          translation: { x: 0, y: 0.25, z: 0 },
        },
        {
          type: 'delete-group',
          groupId: 'group-empty-socket',
        },
        {
          type: 'snap-sockets',
          movingRootId: 'group-shuttle',
          movingSocketId: 'socket-moving',
          targetSocketId: 'socket-target',
          fitRevision: 1,
          rollDegrees: 90,
          offset: { x: 0, y: 0.05, z: 0 },
        },
        {
          type: 'generate-height-from-paint',
          textureId: 'texture-main',
          scope: 'rect',
          rect: { x: 4, y: 4, width: 16, height: 16 },
          invert: true,
          strength: 1.5,
        },
        {
          type: 'draw-height-shape',
          faceId: 'face-wall-front',
          kind: 'filled-rectangle',
          start: { x: 8, y: 8 },
          end: { x: 24, y: 20 },
          value: 200,
        },
        {
          type: 'set-relief-strength',
          textureId: 'texture-main',
          strength: 2,
        },
        {
          type: 'set-relief-enabled',
          textureId: 'texture-main',
          enabled: false,
        },
        {
          type: 'remove-relief',
          textureId: 'texture-main',
        },
        {
          type: 'set-camera-key',
          cameraId: 'camera-front',
          clipId: 'clip-idle',
          frame: 0,
          eye: { x: 0, y: 2, z: 10 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          focus: 10,
          fovDegrees: 50,
        },
        {
          type: 'replace-camera-keys',
          cameraId: 'camera-front',
          clipId: 'clip-idle',
          startFrame: 0,
          endFrame: 24,
          keys: [
            {
              frame: 0,
              eye: { x: 0, y: 2, z: 10 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              focus: 10,
              fovDegrees: 50,
            },
            {
              frame: 24,
              eye: { x: 0, y: 3, z: 9 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              focus: 9,
              fovDegrees: 55,
            },
          ],
        },
        {
          type: 'move-camera-key',
          cameraId: 'camera-front',
          clipId: 'clip-idle',
          fromFrame: 0,
          toFrame: 12,
        },
        {
          type: 'delete-camera-key',
          cameraId: 'camera-front',
          clipId: 'clip-idle',
          frame: 24,
        },
        {
          type: 'bind-camera',
          cameraId: 'camera-front',
          attachmentNodeId: 'part-sign',
          attachmentOffset: { x: 0, y: 1, z: 2 },
          attachmentSpace: 'local',
        },
        {
          type: 'detach-camera',
          cameraId: 'camera-front',
          clipId: 'clip-idle',
          frame: 12,
        },
        {
          type: 'set-property-key',
          clipId: 'clip-idle',
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          frame: 12,
          value: 1.5,
        },
        {
          type: 'replace-property-keys',
          clipId: 'clip-idle',
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 6, value: 1 }],
        },
        {
          type: 'delete-property-key',
          clipId: 'clip-idle',
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          frame: 6,
        },
        {
          type: 'delete-property-track',
          clipId: 'clip-idle',
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
        },
        {
          type: 'create-lamp',
          kind: 'spot',
        },
        {
          type: 'patch-lamp',
          lampId: 'lamp-demo',
          intensity: 2,
        },
        {
          type: 'attach-lamp',
          lampId: 'lamp-demo',
          parentNodeId: null,
        },
        {
          type: 'aim-lamp',
          lampId: 'lamp-demo',
          aimTargetNodeId: null,
        },
        {
          type: 'convert-legacy-light',
          legacyId: 'legacy-1',
        },
        {
          type: 'delete-lamp',
          lampId: 'lamp-demo',
        },
        {
          type: 'remap-clip-time',
          clipId: 'clip-idle',
          operation: {
            kind: 'stretch-interval',
            startFrame: 48,
            endFrameExclusive: 120,
            durationFrames: 168,
          },
          scope: { kind: 'selected', laneIds: ['pose:part-door'] },
          lockedLaneIds: ['camera:camera-hero'],
          dryRun: true,
        },
        {
          type: 'remap-clip-time',
          clipId: 'clip-idle',
          operation: { kind: 'convert-fps', targetFps: 60 },
        },
        {
          type: 'create-bezier-route',
          route: {
            version: 1,
            id: 'route-demo',
            name: 'Route Demo',
            closed: false,
            space: 'world',
            anchors: [
              {
                id: 'a0',
                position: { x: 0, y: 0, z: 0 },
                handleIn: { x: -1, y: 0, z: 0 },
                handleOut: { x: 1, y: 0, z: 0 },
              },
              {
                id: 'a1',
                position: { x: 3, y: 0, z: 0 },
                handleIn: { x: 2, y: 0, z: 0 },
                handleOut: { x: 4, y: 0, z: 0 },
              },
            ],
          },
        },
        {
          type: 'modify-bezier-route',
          routeId: 'route-demo',
          route: {
            version: 1,
            id: 'route-demo',
            name: 'Route Demo Renamed',
            closed: false,
            space: 'world',
            anchors: [
              {
                id: 'a0',
                position: { x: 0, y: 0, z: 0 },
                handleIn: { x: -1, y: 0, z: 0 },
                handleOut: { x: 1, y: 0, z: 0 },
              },
              {
                id: 'a1',
                position: { x: 3, y: 0, z: 0 },
                handleIn: { x: 2, y: 0, z: 0 },
                handleOut: { x: 4, y: 0, z: 0 },
              },
            ],
          },
        },
        { type: 'delete-bezier-route', routeId: 'route-demo' },
        {
          type: 'create-path-constraint',
          constraint: {
            version: 1,
            id: 'constraint-demo',
            subjectId: 'part-door',
            pathRouteId: 'route-demo',
            pathEndFrame: 48,
            attitude: 'keep',
          },
        },
        {
          type: 'modify-path-constraint',
          constraintId: 'constraint-demo',
          constraint: {
            version: 1,
            id: 'constraint-demo',
            subjectId: 'part-door',
            pathRouteId: 'route-demo',
            pathEndFrame: 96,
            attitude: 'keep',
          },
        },
        { type: 'delete-path-constraint', constraintId: 'constraint-demo' },
        {
          type: 'create-camera-rig',
          rig: {
            version: 1,
            id: 'rig-demo',
            cameraId: 'cam-hero',
            profile: 'look-at',
            startFrame: 0,
            endFrame: 48,
            position: { kind: 'saved' },
            aim: { kind: 'world', point: { x: 0, y: 0, z: 0 } },
            lens: { kind: 'saved' },
            shift: { kind: 'saved' },
          },
        },
        {
          type: 'modify-camera-rig',
          rigId: 'rig-demo',
          rig: {
            version: 1,
            id: 'rig-demo',
            cameraId: 'cam-hero',
            profile: 'look-at',
            startFrame: 0,
            endFrame: 96,
            position: { kind: 'saved' },
            aim: { kind: 'world', point: { x: 0, y: 0, z: 0 } },
            lens: { kind: 'saved' },
            shift: { kind: 'saved' },
          },
        },
        { type: 'delete-camera-rig', rigId: 'rig-demo' },
        { type: 'bake-camera-rig', rigId: 'rig-demo', clipId: 'clip-idle' },
        { type: 'bake-path-constraints', clipId: 'clip-idle', constraintId: 'constraint-demo', startFrame: 0, endFrame: 24, confirmReplace: true },
        { type: 'apply-art-profile', profileId: 'retro-industrial', tier: 'reduced', dryRun: true },
        {
          type: 'create-supported-aperture',
          partId: 'part-demo',
          faceId: 'face-demo',
          mode: 'recess',
          margin: 0.1,
          depth: 0.2,
          bevelWidth: 0.02,
          bevelSegments: 2,
        },
        {
          type: 'bind-curved-armor',
          binding: {
            version: 1,
            id: 'armor-bind-demo',
            childId: 'part-demo',
            supportId: 'part-support',
            kind: 'face',
            clearance: 0.1,
            offset: { x: 0, y: 0, z: 0 },
            twistDegrees: 0,
            childScale: { x: 1, y: 1, z: 1 },
            initialTangent: { x: 1, y: 0, z: 0 },
            order: 0,
            anchor: {
              supportId: 'part-support',
              faceId: 'face-demo',
              vertexIds: ['v1', 'v2', 'v3'],
              triangleIndex: 0,
              barycentric: [1, 0, 0],
              initialNormal: { x: 0, y: 1, z: 0 },
              topologyDigest: '0000000000000000',
            },
          },
        },
        { type: 'reflow-curved-armor', manualEditPolicy: 'preserve' },
        { type: 'detach-curved-armor', bindingId: 'armor-bind-demo' },
        { type: 'pin-curved-armor', bindingId: 'armor-bind-demo', offset: { x: 0, y: 0.1, z: 0 } },
        {
          type: 'set-animation-layer-muted',
          clipId: 'clip-idle',
          layerId: 'layer-demo',
          muted: true,
          dryRun: true,
        },
        {
          type: 'bake-animation-layers',
          clipId: 'clip-idle',
          newClipId: 'clip-idle-baked',
          name: 'Idle baked',
          maxKeys: 16384,
          mode: 'new-clip',
          dryRun: true,
        },
        {
          type: 'set-scalar-curve-handle',
          clipId: 'clip-idle',
          layerId: 'layer-demo',
          targetKind: 'material',
          targetId: 'mat-demo',
          property: 'emissiveStrength',
          frame: 0,
          which: 'out',
          handleFrame: 8,
          handleValue: 0.5,
          dryRun: true,
        },
      ],
    }
    // The demo assemblage exceeds the 64-command envelope (one entry per
    // command family plus draw-face-shape variants), so validate it in
    // envelope-sized chunks; coverage assertions below use the whole list.
    for (let start = 0; start < batch.commands.length; start += 64) {
      const chunk = batch.commands.slice(start, start + 64)
      expect(validateEditBatch({ ...batch, commands: chunk })).toEqual([])
    }

    // The generated catalog describes the same batch: the demo covers all 168
    // command types, every demo field is declared in its def, and every
    // required def field is present (draw-face-shape variants checked below).
    const coveredTypes = new Set(batch.commands.map((command) => command.type))
    expect([...coveredTypes].sort()).toEqual(
      EDIT_COMMAND_DECLARATIONS.map((decl) => decl.type).sort(),
    )
    const defs = generatedDefs()
    const commands = batch.commands as unknown as JsonObject[]
    for (const command of commands) {
      const declaration = EDIT_COMMAND_DECLARATIONS.find(
        (decl) => decl.type === command.type,
      )
      if (!declaration || declaration.variants) continue
      const schema = object(defs[declaration.schemaName], declaration.schemaName)
      const properties = object(schema.properties, 'properties')
      for (const field of Object.keys(command)) {
        expect(
          properties[field],
          `${declaration.schemaName}.${field}`,
        ).toBeDefined()
      }
      for (const required of schema.required as string[]) {
        expect(command[required], `${declaration.schemaName}.${required}`).toBeDefined()
      }
    }

    const draw = object(defs.drawFaceShape, 'drawFaceShape')
    const variants = draw.oneOf as JsonObject[]
    expect(variants).toHaveLength(2)
    expect(variants[0].required).not.toContain('space')
    expect(object(object(variants[0].properties).start).$ref).toBe(
      '#/$defs/imagePoint',
    )
    expect(object(object(variants[0].properties).space).const).toBe('image')
    expect(variants[1].required).toContain('space')
    expect(object(object(variants[1].properties).start).$ref).toBe(
      '#/$defs/facePoint',
    )
    expect(object(object(variants[1].properties).space).const).toBe('face')
  })

  it('preserves issue codes, paths and ordering for invalid migrated commands', () => {
    const cases: Array<{
      name: string
      batch: unknown
      expected: Array<{
        code: string
        path: string
        commandIndex: number | null
        field: string
      }>
    }> = [
      {
        name: 'resize-part rejects an unknown axis',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            { type: 'resize-part', partId: 'part-a', axis: 'w', factor: 1 },
          ],
        },
        expected: [
          {
            code: 'invalid-axis',
            path: 'commands[0].axis',
            commandIndex: 0,
            field: 'axis',
          },
        ],
      },
      {
        name: 'resize-part rejects an out-of-range factor',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            { type: 'resize-part', partId: 'part-a', axis: 'x', factor: 0 },
          ],
        },
        expected: [
          {
            code: 'invalid-factor',
            path: 'commands[0].factor',
            commandIndex: 0,
            field: 'factor',
          },
        ],
      },
      {
        name: 'resize-part reports a missing factor',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [{ type: 'resize-part', partId: 'part-a', axis: 'x' }],
        },
        expected: [
          {
            code: 'missing-field',
            path: 'commands[0].factor',
            commandIndex: 0,
            field: 'factor',
          },
        ],
      },
      {
        name: 'transform-part requires at least one transform field',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [{ type: 'transform-part', partId: 'part-a' }],
        },
        expected: [
          {
            code: 'invalid-transform',
            path: 'commands[0]',
            commandIndex: 0,
            field: 'transform',
          },
        ],
      },
      {
        name: 'draw-face-shape rejects an unknown kind first',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'draw-face-shape',
              faceId: 'face-a',
              kind: 'blob',
              start: { x: 0, y: 0 },
              end: { x: 1, y: 1 },
              color: [0, 0, 0, 255],
            },
          ],
        },
        expected: [
          {
            code: 'invalid-shape',
            path: 'commands[0].kind',
            commandIndex: 0,
            field: 'kind',
          },
        ],
      },
      {
        name: 'draw-face-shape validates face-space endpoints in 0..1',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'draw-face-shape',
              faceId: 'face-a',
              kind: 'line',
              start: { x: 1.5, y: 0 },
              end: { x: 1, y: 1 },
              color: [0, 0, 0, 255],
              space: 'face',
            },
          ],
        },
        expected: [
          {
            code: 'invalid-pixel-coordinate',
            path: 'commands[0].start.x',
            commandIndex: 0,
            field: 'start',
          },
        ],
      },
      {
        name: 'unknown fields are reported before field checks',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'resize-part',
              partId: 'part-a',
              axis: 'x',
              factor: 1,
              speed: 2,
            },
          ],
        },
        expected: [
          {
            code: 'unknown-field',
            path: 'commands[0].speed',
            commandIndex: 0,
            field: 'speed',
          },
        ],
      },
      {
        name: 'add-part rejects an unknown primitive',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'add-part',
              primitive: 'pyramid-of-doom',
              position: { x: 0, y: 0, z: 0 },
            },
          ],
        },
        expected: [
          {
            code: 'unknown-primitive',
            path: 'commands[0].primitive',
            commandIndex: 0,
            field: 'primitive',
          },
        ],
      },
      {
        name: 'add-part rejects an unsupported segment value',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'add-part',
              primitive: 'tube',
              position: { x: 0, y: 0, z: 0 },
              segments: 12,
            },
          ],
        },
        expected: [
          {
            code: 'invalid-segments',
            path: 'commands[0].segments',
            commandIndex: 0,
            field: 'segments',
          },
        ],
      },
      {
        name: 'add-part rejects segments on a non-round primitive',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'add-part',
              primitive: 'box',
              position: { x: 0, y: 0, z: 0 },
              segments: 32,
            },
          ],
        },
        expected: [
          {
            code: 'invalid-segments',
            path: 'commands[0].segments',
            commandIndex: 0,
            field: 'segments',
          },
        ],
      },
      {
        name: 'create-clip reports a missing name',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [{ type: 'create-clip', clipId: 'clip-a' }],
        },
        expected: [
          {
            code: 'missing-field',
            path: 'commands[0].name',
            commandIndex: 0,
            field: 'name',
          },
        ],
      },
      {
        name: 'update-clip requires at least one mutable field',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [{ type: 'update-clip', clipId: 'clip-a' }],
        },
        expected: [
          {
            code: 'invalid-clip-update',
            path: 'commands[0].type',
            commandIndex: 0,
            field: 'type',
          },
        ],
      },
      {
        name: 'set-key rejects a negative frame',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'set-key',
              clipId: 'clip-a',
              nodeId: 'part-a',
              frame: -1,
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
          ],
        },
        expected: [
          {
            code: 'invalid-frame',
            path: 'commands[0].frame',
            commandIndex: 0,
            field: 'frame',
          },
        ],
      },
      {
        name: 'envelope revision bounds stay aligned with the schema',
        batch: {
          dslVersion: 1,
          baseRevision: -1,
          commands: [
            { type: 'resize-part', partId: 'part-a', axis: 'x', factor: 1 },
          ],
        },
        expected: [
          {
            code: 'invalid-revision',
            path: 'baseRevision',
            commandIndex: null,
            field: 'baseRevision',
          },
        ],
      },
    ]

    for (const fixture of cases) {
      const issues = validateEditBatch(fixture.batch).map(
        ({ code, path, commandIndex, field }) => ({
          code,
          path,
          commandIndex,
          field,
        }),
      )
      expect(issues, fixture.name).toEqual(fixture.expected)
    }
  })

  it('keeps runtime-only rules explicit for every command', () => {
    const covered = new Set(
      EDIT_BATCH_RUNTIME_ONLY_RULES.map((entry) => entry.command),
    )
    for (const declaration of EDIT_COMMAND_DECLARATIONS) {
      expect(covered.has(declaration.type), declaration.type).toBe(true)
    }
    expect(covered.has('batch')).toBe(true)
    const rules = EDIT_BATCH_RUNTIME_ONLY_RULES.map((entry) => entry.rule).join('\n')
    // Document/session-dependent rejections with their published issue codes.
    expect(rules).toContain('part-locked')
    expect(rules).toContain('keyed-target')
    expect(rules).toContain('stale-revision')
    expect(rules).toContain('finite')
  })
})
