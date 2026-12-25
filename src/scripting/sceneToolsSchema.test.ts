import { describe, expect, it } from 'vitest'

import applyInvalid from '../../src-tauri/crates/modler-mcp/fixtures/apply-invalid-result.json'
import applyStale from '../../src-tauri/crates/modler-mcp/fixtures/apply-stale-result.json'
import applySuccess from '../../src-tauri/crates/modler-mcp/fixtures/apply-success-result.json'
import editBatchFixtures from '../../src-tauri/crates/modler-mcp/fixtures/edit-batches.json'
import modelingExamplesInvalid from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.invalid.json'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'
import inspectionQueryFixtures from '../../src-tauri/crates/modler-mcp/fixtures/inspection-queries.json'
import sceneInspection from '../../src-tauri/crates/modler-mcp/fixtures/scene-inspection.json'
import sceneToolCatalog from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'
import { PRIMITIVE_KINDS } from '../editor/primitives'
import {
  BULK_NAME_FILTER_KINDS as PLANNER_BULK_NAME_FILTER_KINDS,
  MAX_BULK_EDIT_PARTS as PLANNER_MAX_BULK_EDIT_PARTS,
  MAX_BULK_EDIT_PREVIEW_IDS as PLANNER_MAX_BULK_EDIT_PREVIEW_IDS,
} from '../editor/bulkEditPlanner'
import {
  EDIT_DSL_VERSION,
  MAX_BATCH_COMMANDS,
  MAX_BATCH_LABEL_LENGTH,
  MAX_BULK_EDIT_PARTS,
  MAX_BULK_EDIT_PREVIEW_IDS,
  MAX_CLIP_NAME_LENGTH,
  MAX_CHANGE_ENTRY_BYTES,
  MAX_CHANGE_JOURNAL_BYTES,
  MAX_CHANGE_JOURNAL_ENTRIES,
  MAX_CHANGES_PAGE_BYTES,
  MAX_EXPANSION_STEPS_PER_COMMAND,
  MAX_GEOMETRY_CANDIDATES,
  MAX_GEOMETRY_PAGE_BYTES,
  MAX_GEOMETRY_PAIR_CHECKS,
  MAX_INSPECTION_PAGE_ROWS,
  MAX_PREVIEW_BATCH_PARTS,
  MAX_RESIZE_FACTOR,
  MAX_SIMPLIFY_PAGE_BYTES,
  MAX_SIMPLIFY_PREVIEW_PARTS,
  MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES,
  MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS,
  MAX_STABLE_ID_LENGTH,
  MIN_QUATERNION_LENGTH,
  MIN_RESIZE_FACTOR,
  validateEditBatch,
  validateInspectionQuery,
  type EditDslIssueCode,
} from './editDsl'
import {
  DEFAULT_SCENE_RENDER_HEIGHT,
  DEFAULT_SCENE_RENDER_TILT_DEGREES,
  DEFAULT_SCENE_RENDER_WIDTH,
  DEFAULT_SCENE_RENDER_YAW_DEGREES,
  MAX_SCENE_RENDER_DIMENSION,
  MIN_SCENE_RENDER_DIMENSION,
} from './sceneRender'
import { MAX_SCENE_EXPORT_BYTES } from './sceneExport'

interface ToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

interface ToolDefinition {
  name: string
  title?: string
  description: string
  annotations: ToolAnnotations
  inputSchema: JsonObject
}

interface ToolCatalog {
  serverName: string
  tools: ToolDefinition[]
}

type JsonObject = Record<string, unknown>

interface ValidBatchFixture {
  name: string
  batch: unknown
}

interface InvalidBatchFixture extends ValidBatchFixture {
  expectedCodes: EditDslIssueCode[]
}

interface BatchFixtureFile {
  valid: ValidBatchFixture[]
  invalid: InvalidBatchFixture[]
}

interface QueryFixture {
  name: string
  query: unknown
}

interface InvalidQueryFixture extends QueryFixture {
  expectedCodes: string[]
}

interface QueryFixtureFile {
  valid: QueryFixture[]
  invalid: InvalidQueryFixture[]
}

const catalog = sceneToolCatalog as unknown as ToolCatalog
const fixtures = editBatchFixtures as unknown as BatchFixtureFile
const queryFixtures = inspectionQueryFixtures as unknown as QueryFixtureFile

function object(value: unknown, label = 'value'): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as JsonObject
}

function tool(name: string): ToolDefinition {
  const found = catalog.tools.find((candidate) => candidate.name === name)
  if (!found) {
    throw new Error(`missing tool ${name}`)
  }
  return found
}

function applyEditsSchema(): JsonObject {
  return tool('apply_edits').inputSchema
}

function schemaDefinitions(): JsonObject {
  return object(applyEditsSchema().$defs, '$defs')
}

function commandTypes(): string[] {
  const commands = object(object(applyEditsSchema().properties).commands, 'commands')
  const items = object(commands.items, 'commands.items')
  return (items.oneOf as JsonObject[]).map((entry) => {
    const ref = entry.$ref
    if (typeof ref !== 'string') {
      throw new Error('command oneOf entry must be a $ref')
    }
    return ref.replace('#/$defs/', '')
  })
}

function validResizeCommand(partId = 'part-sign') {
  return { type: 'resize-part', partId, axis: 'y', factor: 1.5 }
}

describe('MCP scene tool schema', () => {
  it('publishes the released server and exactly fifteen scene tools', () => {
    expect(catalog.serverName).toBe('lowpoly-modler')
    expect(catalog.tools.map((entry) => entry.name)).toEqual([
      'inspect_scene',
      'apply_edits',
      'render_scene',
      'export_scene',
      'save_project',
      'snapshot_project',
      'new_project',
      'open_project',
      'import_model',
      'apply_generated_component',
      'insert_component',
      'bake_surface_normals',
      'assign_normal_map',
      'camera_view',
      'get_modeling_reference',
    ])
  })

  it('publishes a bounded async assign_normal_map contract with no path or bytes input', () => {
    const assigned = tool('assign_normal_map')
    expect(assigned.annotations.readOnlyHint).toBe(false)
    expect(assigned.annotations.destructiveHint).toBe(false)
    expect(assigned.inputSchema.type).toBe('object')
    expect(assigned.inputSchema.required).toEqual(['baseRevision', 'textureId'])
    expect(assigned.inputSchema.additionalProperties).toBe(false)
    const properties = object(assigned.inputSchema.properties)
    expect(Object.keys(properties)).toEqual([
      'baseRevision',
      'textureId',
      'requestId',
      'directXInput',
      'strength',
      'enabled',
    ])
    expect(object(properties.baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.textureId)).toMatchObject({ type: 'string' })
    expect(object(properties.directXInput)).toMatchObject({ type: 'boolean' })
    expect(object(properties.strength)).toMatchObject({
      type: 'number',
      minimum: 0,
      maximum: 4,
    })
    expect(object(properties.enabled)).toMatchObject({ type: 'boolean' })
    expect(properties.path).toBeUndefined()
    expect(properties.bytes).toBeUndefined()
    expect(properties.filename).toBeUndefined()
    expect(assigned.description).toContain('shared picker slot')
    expect(assigned.description).toContain('exactly one undo step')
    expect(assigned.description).toContain('dimensions exactly matching the page')
    expect(assigned.description).toContain('canonical OpenGL')
    expect(assigned.description).toContain('never becomes the project save destination')
  })

  it('publishes a bounded bake_surface_normals job contract (8ya.2)', () => {
    const bake = tool('bake_surface_normals')
    expect(bake.annotations.readOnlyHint).toBe(false)
    expect(bake.annotations.destructiveHint).toBe(false)
    expect(bake.inputSchema.type).toBe('object')
    expect(bake.inputSchema.required).toEqual(['action'])
    expect(bake.inputSchema.additionalProperties).toBe(false)
    const properties = object(bake.inputSchema.properties)
    expect(Object.keys(properties)).toEqual([
      'action',
      'baseRevision',
      'sourcePartIds',
      'receiverPartIds',
      'receiverFaceIds',
      'projectionDistance',
      'normalStrength',
      'replaceExistingNormalLayer',
      'supersample',
      'gutter',
      'posePolicy',
      'jobId',
      'candidateId',
      'removePartIds',
    ])
    expect(object(properties.action)).toMatchObject({
      type: 'string',
      enum: ['start', 'status', 'cancel', 'commit'],
    })
    expect(object(properties.baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.sourcePartIds)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 1024,
    })
    expect(object(properties.normalStrength)).toMatchObject({
      type: 'number',
      minimum: 0,
      maximum: 4,
    })
    expect(object(properties.posePolicy)).toMatchObject({
      type: 'string',
      enum: ['strict', 'rigid-rest'],
      default: 'strict',
    })
    expect(bake.description).toContain('without re-applying')
    expect(bake.description).toContain('rigid-rest')
    expect(bake.description).toContain('ineligible-removal')
    expect(bake.description).not.toContain('removal-unsupported')
    expect(bake.description).not.toContain('not supported yet')
    expect(bake.description).toContain('bakeCandidateId')
  })

  it('publishes a bounded offline get_modeling_reference index and command contract', () => {
    const reference = tool('get_modeling_reference')
    expect(reference.annotations.readOnlyHint).toBe(true)
    expect(reference.annotations.destructiveHint).toBe(false)
    expect(reference.annotations.idempotentHint).toBe(true)
    expect(reference.inputSchema.type).toBe('object')
    expect(reference.inputSchema.required).toEqual(['topic'])
    expect(reference.inputSchema.additionalProperties).toBe(false)
    const properties = object(reference.inputSchema.properties)
    expect(Object.keys(properties)).toEqual(['topic', 'cursor', 'kind', 'name', 'intent'])
    expect(object(properties.topic)).toMatchObject({
      type: 'string',
      enum: ['index', 'command', 'primitives', 'query', 'examples', 'intent'],
    })
    expect(object(properties.kind)).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 128,
    })
    expect(object(properties.name)).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 128,
    })
    expect(object(properties.intent)).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 128,
    })
    expect(object(properties.cursor).$ref).toBe('#/$defs/referenceCursor')
    const cursor = object(object(reference.inputSchema.$defs).referenceCursor)
    expect(cursor.type).toBe('string')
    expect(cursor.minLength).toBe(1)
    expect(cursor.maxLength).toBe(128)
    expect(reference.description).toContain('without opening the editor')
    expect(reference.description).toContain('16384')
    expect(reference.description).toContain('nextCursor')
    expect(reference.description).toContain('never echoes request text')
    expect(reference.description).toContain('never makes a recovery write')
    expect(reference.description).toContain('topic=command')
    expect(reference.description).toContain('nearest canonical suggestion')
    expect(reference.description).toContain('topic=primitives')
    expect(reference.description).toContain('24 fps')
    expect(reference.description).toContain('topic=query')
    expect(reference.description).toContain('topic=examples')
    expect(reference.description.length).toBeLessThan(2600)
  })

  it('publishes a bounded async import_model contract with no path input', () => {
    const imported = tool('import_model')
    expect(imported.annotations.readOnlyHint).toBe(false)
    expect(imported.annotations.destructiveHint).toBe(false)
    expect(imported.annotations.idempotentHint).toBe(false)
    expect(imported.inputSchema.type).toBe('object')
    expect(imported.inputSchema.required).toEqual(['baseRevision'])
    expect(imported.inputSchema.additionalProperties).toBe(false)
    const properties = object(imported.inputSchema.properties)
    expect(Object.keys(properties)).toEqual(['baseRevision', 'requestId'])
    expect(object(properties.baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.requestId)).toMatchObject({ type: 'string' })
    expect(imported.description).toContain('shared picker slot')
    expect(imported.description).toContain('exactly one revision')
    expect(imported.description).toContain('basename only')
    expect(imported.description).toContain('never changed by an import')
  })

  it('publishes a bounded async open_project contract with no path input', () => {
    const opened = tool('open_project')
    expect(opened.annotations.readOnlyHint).toBe(false)
    expect(opened.annotations.destructiveHint).toBe(true)
    expect(opened.annotations.idempotentHint).toBe(false)
    expect(opened.inputSchema.type).toBe('object')
    expect(opened.inputSchema.required).toEqual(['baseRevision'])
    expect(opened.inputSchema.additionalProperties).toBe(false)
    const properties = object(opened.inputSchema.properties)
    expect(Object.keys(properties)).toEqual(['baseRevision', 'requestId'])
    expect(object(properties.baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.requestId)).toMatchObject({ type: 'string' })
    expect(opened.description).toContain('pending')
    expect(opened.description).toContain('confirmation-required')
    expect(opened.description).toContain('previous save destination restored')
    expect(opened.description).toContain('No raw path or filename is ever returned')
  })

  it('publishes a guarded new_project contract with no path or force input', () => {
    const created = tool('new_project')
    expect(created.annotations.readOnlyHint).toBe(false)
    expect(created.annotations.destructiveHint).toBe(true)
    expect(created.annotations.idempotentHint).toBe(false)
    expect(created.inputSchema.type).toBe('object')
    expect(created.inputSchema.required).toEqual(['baseRevision', 'template'])
    expect(created.inputSchema.additionalProperties).toBe(false)
    const properties = object(created.inputSchema.properties)
    expect(Object.keys(properties)).toEqual(['baseRevision', 'template'])
    expect(object(properties.baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.template)).toMatchObject({
      type: 'string',
      enum: ['blank', 'prop-starter'],
    })
    expect(created.description).toContain('confirmation-required')
    expect(created.description).toContain('no force')
    expect(created.description).toContain('no filesystem path')
  })

  it('publishes bounded save_project and snapshot_project contracts with no path input', () => {
    const saved = tool('save_project')
    expect(saved.annotations.readOnlyHint).toBe(false)
    expect(saved.annotations.destructiveHint).toBe(false)
    expect(saved.annotations.idempotentHint).toBe(true)
    expect(saved.inputSchema.type).toBe('object')
    expect(saved.inputSchema.required).toEqual(['baseRevision'])
    expect(saved.inputSchema.additionalProperties).toBe(false)
    expect(Object.keys(object(saved.inputSchema.properties))).toEqual(['baseRevision'])
    expect(object(object(saved.inputSchema.properties).baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(saved.description).toContain('unsupported-host')
    expect(saved.description).toContain('no filesystem path')

    const snapshot = tool('snapshot_project')
    expect(snapshot.annotations.readOnlyHint).toBe(true)
    expect(snapshot.annotations.destructiveHint).toBe(false)
    expect(snapshot.inputSchema.required).toEqual(['baseRevision'])
    expect(snapshot.inputSchema.additionalProperties).toBe(false)
    expect(Object.keys(object(snapshot.inputSchema.properties))).toEqual([
      'baseRevision',
    ])
    expect(snapshot.description).toContain('application/zip')
    expect(snapshot.description).toContain('never changes the revision, dirty baseline')
  })

  it('publishes a bounded read-only export_scene contract', () => {
    const exported = tool('export_scene')
    expect(exported.annotations.readOnlyHint).toBe(true)
    expect(exported.annotations.destructiveHint).toBe(false)
    expect(exported.annotations.idempotentHint).toBe(true)
    expect(exported.inputSchema.type).toBe('object')
    expect(exported.inputSchema.required).toEqual(['baseRevision'])
    expect(exported.inputSchema.additionalProperties).toBe(false)
    expect(exported.description).toContain('animation-library')
    expect(exported.inputSchema.description).toContain('clipIds')
    const properties = object(exported.inputSchema.properties)
    expect(Object.keys(properties)).toEqual([
      'baseRevision',
      'mode',
      'clipIds',
      'rootGroupId',
      'requestId',
      'format',
      'cameraIds',
      'output',
      'width',
      'height',
      'frameStep',
      'repeat',
      'background',
      'cancel',
      'artifactIndex',
      'offset',
    ])
    expect(object(properties.baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.mode)).toMatchObject({
      type: 'string',
      enum: ['model-with-animations', 'model-only', 'animation-library'],
    })
    const clipIds = object(properties.clipIds)
    expect(clipIds).toMatchObject({
      type: 'array',
      minItems: 1,
      items: { type: 'string', minLength: 1, pattern: '\\S' },
    })
    expect(object(properties.requestId)).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 128,
    })
    expect(exported.description).toContain('pending')
    expect(exported.description).toContain('native save picker')
    expect(exported.description).toContain('no caller path')
    expect(MAX_SCENE_EXPORT_BYTES).toBe(8 * 1024 * 1024)
  })

  it('publishes a bounded read-only render_scene contract', () => {
    const render = tool('render_scene')
    expect(render.annotations.readOnlyHint).toBe(true)
    expect(render.annotations.destructiveHint).toBe(false)
    expect(render.inputSchema.type).toBe('object')
    expect(render.inputSchema.required).toEqual(['baseRevision'])
    expect(render.inputSchema.additionalProperties).toBe(false)
    const properties = object(render.inputSchema.properties)
    expect(Object.keys(properties)).toEqual([
      'baseRevision',
      'width',
      'height',
      'thumbnail',
      'yawDegrees',
      'tiltDegrees',
      'clipId',
      'frame',
      'targetPartIds',
      'targetGroupIds',
      'padding',
      'zoom',
      'view',
      'projection',
      'fovDegrees',
      'cameraMode',
      'background',
      'ditheredLighting',
      'antialias',
      'outline',
      'camera',
      'cameraId',
      'source',
      'previewBatch',
      'isolateNodeIds',
      'visiblePixelTargets',
      'visiblePixelMasks',
      'animated',
      'deliberateCropTargets',
      'views',
      'columns',
      'frames',
      'repeat',
      'frameStep',
      'fps',
      'startFrame',
      'endFrame',
      'speed',
      'direction',
      'paletteBudget',
      'dither',
      'alphaPolicy',
      'bakeCandidateId',
      'hidePartIds',
      'removePartIds',
      'lightDirection',
    ])
    expect(object(properties.baseRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.width)).toMatchObject({
      type: 'integer',
      minimum: MIN_SCENE_RENDER_DIMENSION,
      maximum: MAX_SCENE_RENDER_DIMENSION,
      default: DEFAULT_SCENE_RENDER_WIDTH,
    })
    expect(object(properties.height)).toMatchObject({
      type: 'integer',
      minimum: MIN_SCENE_RENDER_DIMENSION,
      maximum: MAX_SCENE_RENDER_DIMENSION,
      default: DEFAULT_SCENE_RENDER_HEIGHT,
    })
    expect(object(properties.yawDegrees)).toMatchObject({
      type: 'number',
      default: DEFAULT_SCENE_RENDER_YAW_DEGREES,
    })
    expect(object(properties.tiltDegrees)).toMatchObject({
      type: 'number',
      default: DEFAULT_SCENE_RENDER_TILT_DEGREES,
    })
    expect(object(properties.clipId)).toMatchObject({
      type: 'string',
      minLength: 1,
    })
    expect(object(properties.frame)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    for (const field of ['targetPartIds', 'targetGroupIds'] as const) {
      expect(object(properties[field])).toMatchObject({
        type: 'array',
        items: { type: 'string', minLength: 1, pattern: '\\S' },
      })
    }
    expect(object(properties.padding)).toMatchObject({
      type: 'number', minimum: 0, maximum: 10, default: 0,
    })
    expect(object(properties.zoom)).toMatchObject({
      type: 'number', exclusiveMinimum: 0, maximum: 1000, default: 1,
    })
    expect(object(properties.view)).toMatchObject({
      type: 'string',
      enum: ['front', 'back', 'left', 'right', 'three-quarter', 'top'],
    })
    expect(object(properties.cameraMode)).toMatchObject({
      type: 'string',
      enum: ['physical'],
    })
    expect(object(properties.background).anyOf).toEqual([
      { type: 'string', const: 'transparent' },
      {
        type: 'array',
        minItems: 3,
        maxItems: 3,
        items: { type: 'integer', minimum: 0, maximum: 255 },
      },
    ])
    expect(render.description).toContain('background')
    expect(object(properties.cameraId)).toMatchObject({
      type: 'string',
      minLength: 1,
      pattern: '\\S',
    })
    expect(object(properties.previewBatch)).toMatchObject({ type: 'object' })
    expect(object(properties.previewBatch).description).toContain(
      'add-part/create-group',
    )
    expect(object(properties.previewBatch).description).toContain('previewDigest')
    expect(object(properties.previewBatch).description).toContain(
      'transform-part/transform-group, additive',
    )
    expect(object(properties.previewBatch).description).not.toContain(
      'transform-part/transform-group only',
    )
    expect(object(properties.previewBatch).description).not.toContain(
      'Pure synchronous transform,',
    )
    expect(object(properties.previewBatch).description).toContain(
      'add-part/create-group/add-mesh',
    )
    expect(object(properties.previewBatch).description).toContain('weld-parts')
    expect(render.description).toContain(
      'transform-part/transform-group, additive (add-part/create-group/add-mesh), paint and key',
    )
    expect(render.description).not.toContain('pure synchronous transform, add')
    expect(object(properties.isolateNodeIds)).toMatchObject({
      type: 'array',
      minItems: 1,
    })
    expect(
      object(object(properties.isolateNodeIds).items),
    ).toMatchObject({ type: 'string', minLength: 1, pattern: '\\S' })
    expect(properties.isolateNodeIds).not.toHaveProperty('maxItems')
    expect(render.description).toContain('isolateNodeIds')
    expect(object(properties.views)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 9,
    })
    expect(object(object(properties.views).items).anyOf).toEqual([
      { required: ['view'] },
      { required: ['cameraId'] },
      { required: ['source'] },
    ])
    expect(object(properties.columns)).toMatchObject({
      type: 'integer',
      minimum: 1,
    })
    expect(object(properties.frames)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 9,
    })
    expect(object(object(properties.frames).items)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(properties.frames).description).toContain('locked camera')
    expect(render.description).toContain('views')
    expect(render.description).toContain('frames')
    expect(object(properties.visiblePixelTargets)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 16,
    })
    expect(
      object(object(properties.visiblePixelTargets).items),
    ).toMatchObject({ type: 'string', minLength: 1, pattern: '\\S' })
    expect(object(properties.visiblePixelMasks)).toMatchObject({
      type: 'boolean',
    })
    expect(object(properties.visiblePixelMasks).description).toContain(
      'baselineMetrics',
    )
    expect(render.description).toContain('visiblePixelMasks')
    expect(render.description).toContain('previewBatch')
    expect(render.description).toContain('cameraId')
    expect(object(properties.ditheredLighting)).toMatchObject({ type: 'boolean' })
    expect(object(properties.antialias)).toMatchObject({ type: 'boolean' })
    expect(object(properties.outline)).toMatchObject({ type: 'boolean' })
    expect(render.description).toContain('outline')
    const fixedCamera = object(properties.camera)
    expect(fixedCamera.type).toBe('object')
    expect(fixedCamera.additionalProperties).toBe(false)
    expect(fixedCamera.required).toEqual(['position', 'target'])
    const fixedCameraProps = object(fixedCamera.properties)
    expect(Object.keys(fixedCameraProps)).toEqual([
      'position',
      'target',
      'up',
      'projection',
      'fovDegrees',
      'orthoHeight',
      'shift',
      'near',
      'far',
    ])
    for (const field of ['position', 'target', 'up'] as const) {
      expect(object(fixedCameraProps[field]).$ref).toBe('#/$defs/vec3')
    }
    expect(object(fixedCameraProps.projection)).toMatchObject({
      type: 'string',
      enum: ['perspective', 'orthographic'],
    })
    expect(object(fixedCameraProps.fovDegrees)).toMatchObject({
      type: 'number',
      exclusiveMinimum: 0,
      exclusiveMaximum: 180,
    })
    expect(object(fixedCameraProps.orthoHeight)).toMatchObject({
      type: 'number',
      exclusiveMinimum: 0,
    })
    const shift = object(fixedCameraProps.shift)
    expect(shift).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y'],
    })
    expect(object(shift.properties).x).toMatchObject({ type: 'number' })
    expect(object(shift.properties).y).toMatchObject({ type: 'number' })
    expect(object(fixedCameraProps.near)).toMatchObject({
      type: 'number',
      exclusiveMinimum: 0,
    })
    expect(object(fixedCameraProps.far)).toMatchObject({
      type: 'number',
      exclusiveMinimum: 0,
    })
    expect(fixedCamera.description).toContain('shift')
    expect(fixedCamera.description).toContain('near')
    expect(fixedCamera.description).toContain('far')
    expect(fixedCamera.description).toContain('manualDepth')
    expect(render.description).toContain('manualDepth')
    expect(render.description).toContain('shift')
    // Local vec3 def inside the render schema (no cross-tool $ref).
    expect(object(render.inputSchema.$defs).vec3).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y', 'z'],
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
    })
    expect(render.description).toContain('targetPartIds')
    expect(render.description).toContain('unknown-part')
    expect(render.description).toContain('cameraMode')
  })

  it('publishes inspect_scene as empty or exactly one query object', () => {
    const inspect = tool('inspect_scene')
    expect(inspect.annotations.readOnlyHint).toBe(true)
    expect(inspect.inputSchema.type).toBe('object')
    expect(inspect.inputSchema.required).toBeUndefined()
    expect(inspect.inputSchema.additionalProperties).toBe(false)
    const properties = object(inspect.inputSchema.properties)
    expect(Object.keys(properties)).toEqual(['remember', 'ifUnchanged', 'query'])
    expect(properties.remember).toMatchObject({ const: true })
    expect(properties.ifUnchanged).toMatchObject({
      type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$',
    })
    const query = object(properties.query)
    expect((query.oneOf as JsonObject[]).map((entry) => entry.$ref)).toEqual([
      '#/$defs/summaryQuery',
      '#/$defs/groupsQuery',
      '#/$defs/clipTrackSummaryQuery',
      '#/$defs/clipsQuery',
      '#/$defs/keysQuery',
      '#/$defs/facePaintQuery',
      '#/$defs/sheetLayoutQuery',
      '#/$defs/uvLayoutQuery',
      '#/$defs/intersectionsQuery',
      '#/$defs/contactGraphQuery',
      '#/$defs/scopedDiagnosticsQuery',
      '#/$defs/sharedRigQuery',
      '#/$defs/partTopologyQuery',
      '#/$defs/partsQuery',
      '#/$defs/facesQuery',
      '#/$defs/changesQuery',
      '#/$defs/geometryQuery',
      '#/$defs/simplifyJobQuery',
      '#/$defs/simplifyPreviewQuery',
      '#/$defs/packPreviewQuery',
      '#/$defs/deleteGroupPreviewQuery',
      '#/$defs/socketFitQuery',
      '#/$defs/primitiveSegmentsPreviewQuery',
      '#/$defs/exportBudgetQuery',
      '#/$defs/viewportStatsQuery',
      '#/$defs/nodeMetadataQuery',
      '#/$defs/assetCheckQuery',
      '#/$defs/skinAuthoringQuery',
      '#/$defs/cinematicBindingsQuery',
      '#/$defs/cinematicPlanQuery',
      '#/$defs/materialsQuery',
      '#/$defs/cinematicRecordsQuery',
      '#/$defs/reliefPagesQuery',
      '#/$defs/spatialQuery',
      '#/$defs/motionAnalysisQuery',
      '#/$defs/solidPaletteQuery',
      '#/$defs/surfaceAnalysisQuery',
      '#/$defs/colorConsolidationProposalQuery',
      '#/$defs/camerasQuery',
      '#/$defs/cameraKeysQuery',
      '#/$defs/screenLayoutQuery',
      '#/$defs/targetPreviewQuery',
      '#/$defs/savedPosesQuery',
      '#/$defs/posePreviewQuery',
      '#/$defs/shotPlanQuery',
      '#/$defs/shotAnalysisQuery',
      '#/$defs/instancesQuery',
      '#/$defs/lightingQuery',
      '#/$defs/bulkEditPreviewQuery',
      '#/$defs/editBatchPreflightQuery',
      '#/$defs/weldPreviewQuery',
      '#/$defs/shotRegionsQuery',
    ])
    expect(inspect.inputSchema.description).toContain('shared-rig')
    expect(inspect.description).toContain('compact summary')
    expect(inspect.description.indexOf('compact summary')).toBeLessThan(
      inspect.description.indexOf('complete SceneInspection'),
    )
    expect(inspect.inputSchema.description).toContain('summary')
    expect(inspect.description).toContain('Shared Rig')
    expect(inspect.description).toContain('part-topology')
    expect(inspect.inputSchema.description).toContain('part-topology')
    expect(inspect.description.length).toBeLessThan(3200)
    expect(String(inspect.inputSchema.description).length).toBeLessThan(2900)
    expect(inspect.description).toContain('topic=query')

    const definitions = object(inspect.inputSchema.$defs)
    const summaryQuery = object(definitions.summaryQuery)
    expect(summaryQuery.required).toEqual(['kind'])
    expect(summaryQuery.additionalProperties).toBe(false)
    expect(object(object(summaryQuery.properties).kind).const).toBe('summary')
    expect(object(object(summaryQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(summaryQuery.properties))).toEqual([
      'kind',
      'cursor',
    ])
    expect(object(definitions.clipsQuery).required).toEqual(['kind'])
    expect(
      object(object(definitions.clipsQuery).properties)
        .includeLibraryEligibility,
    ).toMatchObject({ type: 'boolean' })
    const groupsQuery = object(definitions.groupsQuery)
    expect(groupsQuery.required).toEqual(['kind'])
    expect(groupsQuery.additionalProperties).toBe(false)
    expect(object(object(groupsQuery.properties).kind).const).toBe('groups')
    expect(object(object(groupsQuery.properties).parentGroupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(groupsQuery.properties).includeDescendants).type).toBe(
      'boolean',
    )
    expect(object(object(groupsQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(groupsQuery.properties))).toEqual([
      'kind',
      'parentGroupId',
      'includeDescendants',
      'cursor',
    ])
    const keysQuery = object(definitions.keysQuery)
    expect(keysQuery.required).toEqual(['kind', 'clipId'])
    expect(keysQuery.additionalProperties).toBe(false)
    expect(object(object(keysQuery.properties).nodeId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(keysQuery.properties).includeDescendants).type).toBe(
      'boolean',
    )
    expect(Object.keys(object(keysQuery.properties))).toEqual([
      'kind',
      'clipId',
      'nodeId',
      'nodeIds',
      'channels',
      'includeDescendants',
      'cursor',
    ])
    expect(object(object(keysQuery.properties).nodeIds)).toMatchObject({
      type: 'array', minItems: 1, maxItems: 32, uniqueItems: true,
      items: { $ref: '#/$defs/referenceId' },
    })
    expect(object(object(keysQuery.properties).channels)).toMatchObject({
      type: 'array', minItems: 1, uniqueItems: true,
      items: { enum: ['position', 'rotation', 'scale'] },
    })
    expect(inspect.inputSchema.description).toContain('groups')
    expect(object(definitions.facePaintQuery).required).toEqual(['kind'])
    expect(object(definitions.facePaintQuery).additionalProperties).toBe(false)
    expect(object(definitions.facePaintQuery).anyOf).toEqual([
      { required: ['faceId'] },
      { required: ['faceRef'] },
    ])
    const facePaintRef = object(
      object(object(definitions.facePaintQuery).properties).faceRef,
    )
    expect(facePaintRef.additionalProperties).toBe(false)
    expect(facePaintRef.required).toEqual(['partId', 'name'])
    expect(object(object(facePaintRef.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(facePaintRef.properties).name)).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '\\S',
    })
    expect(object(definitions.intersectionsQuery).required).toEqual(['kind'])
    const sharedRigQuery = object(definitions.sharedRigQuery)
    expect(sharedRigQuery.required).toEqual(['kind'])
    expect(sharedRigQuery.additionalProperties).toBe(false)
    expect(object(object(sharedRigQuery.properties).kind).const).toBe(
      'shared-rig',
    )
    expect(object(object(sharedRigQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(sharedRigQuery.properties))).toEqual([
      'kind',
      'cursor',
    ])
    const scopedDiagnosticsQuery = object(definitions.scopedDiagnosticsQuery)
    expect(scopedDiagnosticsQuery.required).toEqual(['kind'])
    expect(scopedDiagnosticsQuery.additionalProperties).toBe(false)
    expect(object(object(scopedDiagnosticsQuery.properties).kind).const).toBe(
      'scoped-diagnostics',
    )
    expect(object(object(scopedDiagnosticsQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(object(object(scopedDiagnosticsQuery.properties).clipId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(Object.keys(object(scopedDiagnosticsQuery.properties))).toEqual([
      'kind',
      'clipId',
      'frame',
      'frames',
      'width',
      'height',
      'cameras',
      'camera',
      'partIds',
      'classes',
      'defectOnly',
      'hideIntentional',
      'query',
      'maxEvents',
      'maxIssues',
      'thinStripThresholdPx',
      'depthTieThresholdNdc',
      'toleranceM',
      'clearanceM',
      'detailPairs',
      'intentionalContacts',
      'includeFragile',
      'includePosed',
      'cursor',
    ])
    const partTopologyQuery = object(definitions.partTopologyQuery)
    expect(partTopologyQuery.required).toEqual(['kind', 'partId', 'element'])
    expect(partTopologyQuery.additionalProperties).toBe(false)
    expect(object(object(partTopologyQuery.properties).kind).const).toBe(
      'part-topology',
    )
    expect(object(object(partTopologyQuery.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(partTopologyQuery.properties).element).enum).toEqual([
      'vertices',
      'edges',
      'faces',
    ])
    expect(object(object(partTopologyQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(partTopologyQuery.properties))).toEqual([
      'kind',
      'partId',
      'element',
      'cursor',
    ])
    const partsQuery = object(definitions.partsQuery)
    expect(partsQuery.required).toEqual(['kind'])
    expect(partsQuery.additionalProperties).toBe(false)
    expect(object(object(partsQuery.properties).kind).const).toBe('parts')
    expect(object(object(partsQuery.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(partsQuery.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(partsQuery.properties).includeDescendants).type).toBe(
      'boolean',
    )
    expect(object(object(partsQuery.properties).fields).type).toBe('array')
    expect(
      object(object(object(partsQuery.properties).fields).items).enum,
    ).toEqual([
      'id',
      'name',
      'parentGroupId',
      'position',
      'rotation',
      'scale',
      'pivot',
      'bounds',
    ])
    expect(object(object(partsQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(partsQuery.properties))).toEqual([
      'kind',
      'groupId',
      'partId',
      'includeDescendants',
      'fields',
      'cursor',
    ])
    const facesQuery = object(definitions.facesQuery)
    expect(facesQuery.required).toEqual(['kind'])
    expect(facesQuery.additionalProperties).toBe(false)
    expect(object(object(facesQuery.properties).kind).const).toBe('faces')
    expect(object(object(facesQuery.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(facesQuery.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(facesQuery.properties).includeDescendants).type).toBe(
      'boolean',
    )
    expect(
      object(object(object(facesQuery.properties).fields).items).enum,
    ).toEqual(['id', 'partId', 'baseColor', 'textureId', 'paintable', 'materialId'])
    expect(object(object(facesQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(facesQuery.properties))).toEqual([
      'kind',
      'groupId',
      'partId',
      'includeDescendants',
      'fields',
      'cursor',
    ])
    expect(inspect.description).toContain('Scoped parts and faces')
    const changesQuery = object(definitions.changesQuery)
    expect(changesQuery.required).toEqual(['kind', 'sinceRevision'])
    expect(changesQuery.additionalProperties).toBe(false)
    expect(object(object(changesQuery.properties).kind).const).toBe('changes')
    expect(object(object(changesQuery.properties).sinceRevision)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(object(changesQuery.properties).generation).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(changesQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(changesQuery.properties))).toEqual([
      'kind',
      'sinceRevision',
      'generation',
      'cursor',
    ])
    expect(inspect.description).toContain('changes query')
    expect(inspect.description).toContain('resyncRequired')
    expect(inspect.inputSchema.description).toContain('sinceRevision')
    const geometryQuery = object(definitions.geometryQuery)
    expect(geometryQuery.required).toEqual(['kind'])
    expect(geometryQuery.additionalProperties).toBe(false)
    expect(object(object(geometryQuery.properties).kind).const).toBe('geometry')
    expect(object(object(geometryQuery.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(geometryQuery.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(geometryQuery.properties).includeDescendants).type).toBe(
      'boolean',
    )
    expect(object(object(geometryQuery.properties).rankBy).enum).toEqual([
      'triangles',
      'polygons',
      'vertices',
    ])
    expect(
      object(object(geometryQuery.properties).surfaceNodeIds).maxItems,
    ).toBe(32)
    expect(
      object(object(geometryQuery.properties).detailPairs).maxItems,
    ).toBe(16)
    expect(
      object(
        object(
          object(object(geometryQuery.properties).detailPairs).items,
        ).properties,
      ).detailId,
    ).toBeDefined()
    expect(
      object(object(geometryQuery.properties).surfaceTolerance).default,
    ).toBe(0.001)
    expect(object(object(geometryQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(geometryQuery.properties))).toEqual([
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
    ])
    expect(inspect.description).toContain('geometry query')
    expect(inspect.inputSchema.description).toContain('geometry query')
    const exportBudgetQuery = object(definitions.exportBudgetQuery)
    expect(exportBudgetQuery.required).toEqual(['kind'])
    expect(exportBudgetQuery.additionalProperties).toBe(false)
    expect(object(object(exportBudgetQuery.properties).kind).const).toBe(
      'export-budget',
    )
    expect(Object.keys(object(exportBudgetQuery.properties))).toEqual(['kind'])
    expect(inspect.description).toContain('export-budget query')
    expect(inspect.inputSchema.description).toContain('export-budget query')
    const viewportStatsQuery = object(definitions.viewportStatsQuery)
    expect(viewportStatsQuery.required).toEqual(['kind'])
    expect(viewportStatsQuery.additionalProperties).toBe(false)
    expect(object(object(viewportStatsQuery.properties).kind).const).toBe(
      'viewport-stats',
    )
    expect(object(viewportStatsQuery.properties).playbackWindowMs).toEqual({
      type: 'integer', minimum: 250, maximum: 5000,
    })
    expect(object(definitions.solidPaletteQuery).properties).toMatchObject({
      kind: { const: 'solid-palette' },
      cursor: { $ref: '#/$defs/inspectionCursor' },
    })
    expect(inspect.description).toContain('viewport-stats query')
    expect(inspect.inputSchema.description).toContain('viewport-stats query')
    const nodeMetadataQuery = object(definitions.nodeMetadataQuery)
    expect(nodeMetadataQuery.required).toEqual(['kind', 'nodeId'])
    expect(nodeMetadataQuery.additionalProperties).toBe(false)
    expect(object(object(nodeMetadataQuery.properties).kind).const).toBe(
      'node-metadata',
    )
    expect(object(object(nodeMetadataQuery.properties).nodeId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(Object.keys(object(nodeMetadataQuery.properties))).toEqual([
      'kind',
      'nodeId',
    ])
    expect(inspect.description).toContain('node-metadata query')
    expect(inspect.inputSchema.description).toContain('node-metadata query')
    const materialsQuery = object(definitions.materialsQuery)
    expect(materialsQuery.required).toEqual(['kind'])
    expect(materialsQuery.additionalProperties).toBe(false)
    expect(object(object(materialsQuery.properties).kind).const).toBe('materials')
    expect(object(object(materialsQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(materialsQuery.properties))).toEqual([
      'kind',
      'cursor',
    ])
    const reliefPagesQuery = object(definitions.reliefPagesQuery)
    expect(reliefPagesQuery.required).toEqual(['kind'])
    expect(reliefPagesQuery.additionalProperties).toBe(false)
    expect(object(object(reliefPagesQuery.properties).kind).const).toBe(
      'relief-pages',
    )
    expect(object(object(reliefPagesQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(reliefPagesQuery.properties))).toEqual([
      'kind',
      'cursor',
    ])
    expect(inspect.inputSchema.description).toContain('relief-pages')
    const spatialQuery = object(definitions.spatialQuery)
    expect(spatialQuery.required).toEqual(['kind'])
    expect(spatialQuery.additionalProperties).toBe(false)
    expect(spatialQuery.anyOf).toEqual([
      { required: ['nodeId'] },
      { required: ['groupId'] },
    ])
    expect(object(object(spatialQuery.properties).kind).const).toBe('spatial')
    expect(object(object(spatialQuery.properties).nodeId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(spatialQuery.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(spatialQuery.properties).clipId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(spatialQuery.properties).frame)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(
      object(object(spatialQuery.properties).includeDescendants),
    ).toMatchObject({ type: 'boolean' })
    expect(object(object(spatialQuery.properties).cursor).$ref).toBe(
      '#/$defs/spatialPageCursor',
    )
    expect(Object.keys(object(spatialQuery.properties))).toEqual([
      'kind',
      'nodeId',
      'includeDescendants',
      'groupId',
      'clipId',
      'frame',
      'cursor',
    ])
    expect(spatialQuery.description).toContain('bounds')
    expect(spatialQuery.description).toContain('stale-revision')
    const motionAnalysisQuery = object(definitions.motionAnalysisQuery)
    expect(motionAnalysisQuery.required).toEqual([
      'kind',
      'clipId',
      'targetIds',
      'frameRange',
    ])
    expect(motionAnalysisQuery.additionalProperties).toBe(false)
    expect(typeof motionAnalysisQuery.description).toBe('string')
    expect(String(motionAnalysisQuery.description)).toContain('reference')
    expect(String(motionAnalysisQuery.description)).toContain('partial')
    expect(String(motionAnalysisQuery.description)).toContain('clearance')
    expect(object(object(motionAnalysisQuery.properties).kind).const).toBe(
      'motion-analysis',
    )
    const motionProperties = object(motionAnalysisQuery.properties)
    expect(object(motionProperties.clipId).$ref).toBe('#/$defs/referenceId')
    expect(object(motionProperties.relativeTo).$ref).toBe('#/$defs/referenceId')
    expect(object(motionProperties.targetIds)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 16,
    })
    expect(
      object(object(motionProperties.targetIds).items).$ref,
    ).toBe('#/$defs/referenceId')
    const pairsSchema = object(motionProperties.pairs)
    expect(pairsSchema).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 16,
    })
    const pairItem = object(object(pairsSchema.items))
    expect(pairItem.additionalProperties).toBe(false)
    expect(pairItem.required).toEqual(['partIds'])
    const pairProperties = object(pairItem.properties)
    expect(Object.keys(pairProperties)).toEqual([
      'partIds',
      'tolerance',
      'clearance',
    ])
    expect(object(pairProperties.partIds)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: 2,
    })
    expect(object(object(pairProperties.partIds).items).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(pairProperties.tolerance)).toMatchObject({
      type: 'number',
      minimum: 0,
    })
    expect(object(pairProperties.clearance)).toMatchObject({
      type: 'number',
      minimum: 0,
    })
    expect(object(motionProperties.tolerance)).toMatchObject({
      type: 'number',
      minimum: 0,
    })
    expect(object(motionProperties.clearance)).toMatchObject({
      type: 'number',
      minimum: 0,
    })
    const frameRange = object(motionProperties.frameRange)
    expect(frameRange.required).toEqual(['start', 'end', 'step'])
    expect(frameRange.additionalProperties).toBe(false)
    expect(Object.keys(object(frameRange.properties))).toEqual([
      'start',
      'end',
      'step',
    ])
    expect(object(object(frameRange.properties).start)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(object(frameRange.properties).end)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(object(frameRange.properties).step)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(Object.keys(motionProperties)).toEqual([
      'kind',
      'autoPairs',
      'clipId',
      'targetIds',
      'relativeTo',
      'frameRange',
      'pairs',
      'tolerance',
      'clearance',
    ])
    expect(motionProperties).not.toHaveProperty('cursor')
    expect(inspect.description).toContain('motion-analysis')
    const surfaceAnalysisQuery = object(definitions.surfaceAnalysisQuery)
    expect(surfaceAnalysisQuery.required).toEqual(['kind'])
    expect(surfaceAnalysisQuery.additionalProperties).toBe(false)
    expect(typeof surfaceAnalysisQuery.description).toBe('string')
    expect(String(surfaceAnalysisQuery.description)).toContain('shared sheets')
    expect(String(surfaceAnalysisQuery.description)).toContain('no texel bytes')
    expect(String(surfaceAnalysisQuery.description)).toContain('4m0.5')
    expect(object(object(surfaceAnalysisQuery.properties).kind).const).toBe(
      'surface-analysis',
    )
    const surfaceProperties = object(surfaceAnalysisQuery.properties)
    expect(object(surfaceProperties.groupId).$ref).toBe('#/$defs/referenceId')
    expect(object(surfaceProperties.partId).$ref).toBe('#/$defs/referenceId')
    expect(object(surfaceProperties.includeDescendants)).toMatchObject({
      type: 'boolean',
    })
    expect(object(surfaceProperties.includeSheetEvidence)).toMatchObject({
      type: 'boolean',
    })
    expect(String(object(surfaceProperties.includeSheetEvidence).description))
      .toContain('legacy response unchanged')
    expect(object(surfaceProperties.cursor).$ref).toBe('#/$defs/inspectionCursor')
    expect(Object.keys(surfaceProperties)).toEqual([
      'kind',
      'groupId',
      'partId',
      'includeDescendants',
      'includeSheetEvidence',
      'cursor',
    ])
    expect(inspect.description).toContain('surface-analysis')
    expect(inspect.inputSchema.description).toContain('surface-analysis')
    const colorConsolidationQuery = object(
      definitions.colorConsolidationProposalQuery,
    )
    expect(colorConsolidationQuery.required).toEqual(['kind', 'maxChannelDelta'])
    expect(colorConsolidationQuery.additionalProperties).toBe(false)
    expect(typeof colorConsolidationQuery.description).toBe('string')
    expect(String(colorConsolidationQuery.description)).toContain('no transitive drift')
    expect(String(colorConsolidationQuery.description)).toContain('previewDigest')
    expect(String(colorConsolidationQuery.description)).toContain('Read-only')
    expect(object(object(colorConsolidationQuery.properties).kind).const).toBe(
      'color-consolidation-proposal',
    )
    const consolidationProperties = object(colorConsolidationQuery.properties)
    expect(object(consolidationProperties.maxChannelDelta)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 255,
    })
    expect(object(consolidationProperties.groupId).$ref).toBe('#/$defs/referenceId')
    expect(object(consolidationProperties.partId).$ref).toBe('#/$defs/referenceId')
    expect(object(consolidationProperties.includeDescendants)).toMatchObject({
      type: 'boolean',
    })
    expect(consolidationProperties).not.toHaveProperty('cursor')
    expect(Object.keys(consolidationProperties)).toEqual([
      'kind',
      'maxChannelDelta',
      'groupId',
      'partId',
      'includeDescendants',
    ])
    expect(inspect.description).toContain('color-consolidation-proposal')
    expect(inspect.inputSchema.description).toContain(
      'color-consolidation-proposal',
    )
    const spatialPageCursor = object(definitions.spatialPageCursor)
    expect(spatialPageCursor.required).toEqual(['revision', 'offset'])
    expect(spatialPageCursor.additionalProperties).toBe(false)
    expect(Object.keys(object(spatialPageCursor.properties))).toEqual([
      'revision',
      'offset',
      'frame',
      'clipId',
    ])
    expect(object(object(spatialPageCursor.properties).frame).anyOf).toEqual([
      { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      { type: 'null' },
    ])
    expect(object(object(spatialPageCursor.properties).clipId).anyOf).toEqual([
      { $ref: '#/$defs/referenceId' },
      { type: 'null' },
    ])
    const camerasQuery = object(definitions.camerasQuery)
    expect(camerasQuery.required).toEqual(['kind'])
    expect(camerasQuery.additionalProperties).toBe(false)
    expect(object(object(camerasQuery.properties).kind).const).toBe('cameras')
    expect(object(object(camerasQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(camerasQuery.properties))).toEqual([
      'kind',
      'cameraId',
      'cursor',
    ])
    expect(object(object(camerasQuery.properties).cameraId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(camerasQuery.description).toContain('isOutput')
    expect(camerasQuery.description).toContain('locked')
    expect(camerasQuery.description).toContain('shift')
    expect(camerasQuery.description).toContain('near')
    expect(camerasQuery.description).toContain('far')
    expect(camerasQuery.description).toContain('cameraId')
    const cameraKeysQuery = object(definitions.cameraKeysQuery)
    expect(cameraKeysQuery.required).toEqual(['kind', 'cameraId'])
    expect(cameraKeysQuery.additionalProperties).toBe(false)
    expect(object(object(cameraKeysQuery.properties).kind).const).toBe(
      'camera-keys',
    )
    expect(object(object(cameraKeysQuery.properties).cameraId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(cameraKeysQuery.properties).clipId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(cameraKeysQuery.properties).frame)).toMatchObject({
      type: 'integer',
      minimum: 0,
    })
    expect(object(object(cameraKeysQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(Object.keys(object(cameraKeysQuery.properties))).toEqual([
      'kind',
      'cameraId',
      'clipId',
      'frame',
      'cursor',
    ])
    expect(cameraKeysQuery.description).toContain('coordinateSpace')
    expect(cameraKeysQuery.description).toContain('keySelection')
    expect(cameraKeysQuery.description).toContain('sampled')
    const lightingQuery = object(definitions.lightingQuery)
    expect(lightingQuery.required).toEqual(['kind'])
    expect(lightingQuery.additionalProperties).toBe(false)
    expect(object(object(lightingQuery.properties).kind).const).toBe('lighting')
    expect(Object.keys(object(lightingQuery.properties))).toEqual(['kind'])
    expect(lightingQuery.properties).not.toHaveProperty('cursor')
    expect(lightingQuery.properties).not.toHaveProperty('groupId')
    expect(lightingQuery.properties).not.toHaveProperty('partId')
    expect(String(lightingQuery.description)).toContain('pointLights')
    expect(String(lightingQuery.description)).toContain('authored')
    expect(String(lightingQuery.description)).toContain('effective')
    expect(inspect.description).toContain('lighting query')
    expect(inspect.inputSchema.description).toContain('lighting query')
    const screenLayoutQuery = object(definitions.screenLayoutQuery)
    expect(screenLayoutQuery.required).toEqual(['kind', 'nodeIds'])
    expect(screenLayoutQuery.additionalProperties).toBe(false)
    expect(screenLayoutQuery.anyOf).toEqual([
      { required: ['cameraId'] },
      { required: ['camera'] },
    ])
    expect(object(object(screenLayoutQuery.properties).kind).const).toBe(
      'screen-layout',
    )
    expect(object(object(screenLayoutQuery.properties).nodeIds)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 64,
    })
    expect(
      object(object(object(screenLayoutQuery.properties).nodeIds).items).$ref,
    ).toBe('#/$defs/referenceId')
    expect(object(object(screenLayoutQuery.properties).cameraId).$ref).toBe(
      '#/$defs/referenceId',
    )
    const screenCamera = object(object(screenLayoutQuery.properties).camera)
    expect(screenCamera.required).toEqual(['position', 'target'])
    expect(screenCamera.additionalProperties).toBe(false)
    expect(object(object(screenCamera.properties).position).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(object(object(screenCamera.properties).projection).enum).toEqual([
      'perspective',
      'orthographic',
    ])
    expect(object(object(screenLayoutQuery.properties).width)).toMatchObject({
      type: 'integer',
      minimum: 16,
      maximum: 1024,
      default: 512,
    })
    expect(object(object(screenLayoutQuery.properties).height)).toMatchObject({
      type: 'integer',
      minimum: 16,
      maximum: 1024,
      default: 512,
    })
    expect(Object.keys(object(screenLayoutQuery.properties))).toEqual([
      'kind',
      'nodeIds',
      'cameraId',
      'camera',
      'width',
      'height',
      'clipId',
      'frame',
    ])
    expect(screenLayoutQuery.properties).not.toHaveProperty('cursor')
    expect(screenLayoutQuery.description).toContain('normalized')
    expect(screenLayoutQuery.description).toContain('render_scene')
    expect(screenLayoutQuery.description).toContain('shift')
    expect(screenLayoutQuery.description).toContain('near/far')
    const shotPlanQuery = object(definitions.shotPlanQuery)
    expect(shotPlanQuery.required).toEqual(['kind', 'clipId', 'views'])
    expect(shotPlanQuery.additionalProperties).toBe(false)
    expect(object(object(shotPlanQuery.properties).kind).const).toBe('shot-plan')
    expect(object(object(shotPlanQuery.properties).views)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 9,
    })
    expect(shotPlanQuery.description).toContain('Read-only')
    expect(Object.keys(object(shotPlanQuery.properties))).toEqual(
      expect.arrayContaining([
        'kind',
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
      ]),
    )
    const shotAnalysisQuery = object(definitions.shotAnalysisQuery)
    expect(shotAnalysisQuery.required).toEqual(['kind', 'clipId', 'subjectIds'])
    expect(shotAnalysisQuery.additionalProperties).toBe(false)
    expect(object(object(shotAnalysisQuery.properties).kind).const).toBe('shot-analysis')
    expect(object(object(shotAnalysisQuery.properties).subjectIds)).toMatchObject({
      type: 'array', minItems: 1, maxItems: 16,
    })
    expect(object(object(shotAnalysisQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(object(object(shotAnalysisQuery.properties).maxSamples)).toMatchObject({
      type: 'integer', minimum: 1, maximum: 1024,
    })
    expect(object(object(shotAnalysisQuery.properties).safeInset)).toMatchObject({
      type: 'number', minimum: 0, exclusiveMaximum: 0.5,
    })
    expect(shotAnalysisQuery.description).toContain('Read-only render-free')
    expect(Object.keys(object(shotAnalysisQuery.properties))).toEqual([
      'kind', 'baseRevision', 'expectedRevision', 'clipId', 'source',
      'subjectIds', 'width', 'height', 'repeat', 'frameStep', 'fps',
      'startFrame', 'endFrame', 'speed', 'direction', 'maxSamples',
      'maxVertexSamples', 'safeInset', 'thresholds', 'deliberateExceptions',
      'deliberateCropSubjectIds', 'beats', 'cuts', 'cursor',
    ])
    expect(inspect.description).toContain('materials query')
    expect(inspect.inputSchema.description).toContain('materials query')
    const instancesQuery = object(definitions.instancesQuery)
    expect(instancesQuery.required).toEqual(['kind'])
    expect(instancesQuery.additionalProperties).toBe(false)
    expect(object(object(instancesQuery.properties).kind).const).toBe('instances')
    expect(Object.keys(object(instancesQuery.properties))).toEqual(['kind', 'cursor'])
    expect(object(object(instancesQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(instancesQuery.description).toContain('instances')
    const simplifyPreviewQuery = object(definitions.simplifyPreviewQuery)
    expect(simplifyPreviewQuery.required).toEqual(['kind'])
    expect(simplifyPreviewQuery.additionalProperties).toBe(false)
    expect(object(object(simplifyPreviewQuery.properties).kind).const).toBe(
      'simplify-preview',
    )
    expect(object(object(simplifyPreviewQuery.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(simplifyPreviewQuery.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(simplifyPreviewQuery.properties).includeDescendants).type).toBe(
      'boolean',
    )
    expect(object(object(simplifyPreviewQuery.properties).cursor).$ref).toBe(
      '#/$defs/inspectionCursor',
    )
    expect(object(object(simplifyPreviewQuery.properties).batched).type).toBe(
      'boolean',
    )
    expect(simplifyPreviewQuery.description).toContain('batched:true')
    expect(simplifyPreviewQuery.description).toContain('skipReasonCounts')
    expect(Object.keys(object(simplifyPreviewQuery.properties))).toEqual([
      'kind',
      'groupId',
      'partId',
      'includeDescendants',
      'batched',
      'cursor',
    ])
    expect(inspect.description).toContain('simplify-preview')
    expect(inspect.inputSchema.description).toContain('simplify-preview')
    const deleteGroupPreviewQuery = object(
      definitions.deleteGroupPreviewQuery,
    )
    expect(deleteGroupPreviewQuery.required).toEqual(['kind', 'groupId'])
    expect(deleteGroupPreviewQuery.additionalProperties).toBe(false)
    expect(
      object(object(deleteGroupPreviewQuery.properties).kind).const,
    ).toBe('delete-group-preview')
    expect(
      object(object(deleteGroupPreviewQuery.properties).groupId).$ref,
    ).toBe('#/$defs/referenceId')
    expect(
      object(object(deleteGroupPreviewQuery.properties).subtree).type,
    ).toBe('boolean')
    expect(Object.keys(object(deleteGroupPreviewQuery.properties))).toEqual([
      'kind',
      'groupId',
      'subtree',
    ])
    expect(inspect.inputSchema.description).toContain(
      'delete-group-preview',
    )
    const socketFitQuery = object(definitions.socketFitQuery)
    expect(socketFitQuery.required).toEqual([
      'kind',
      'movingRootId',
      'movingSocketId',
      'targetSocketId',
    ])
    expect(socketFitQuery.additionalProperties).toBe(false)
    expect(object(object(socketFitQuery.properties).kind).const).toBe(
      'socket-fit',
    )
    expect(
      object(object(socketFitQuery.properties).movingRootId).$ref,
    ).toBe('#/$defs/referenceId')
    expect(
      object(object(socketFitQuery.properties).targetSocketId).$ref,
    ).toBe('#/$defs/referenceId')
    expect(
      object(object(socketFitQuery.properties).rollDegrees).type,
    ).toBe('number')
    expect(Object.keys(object(socketFitQuery.properties))).toEqual([
      'kind',
      'movingRootId',
      'movingSocketId',
      'targetSocketId',
      'rollDegrees',
      'offset',
    ])
    expect(inspect.inputSchema.description).toContain('socket-fit')
    expect(MAX_BULK_EDIT_PARTS).toBe(256)
    expect(MAX_BULK_EDIT_PREVIEW_IDS).toBe(64)
    expect(MAX_BULK_EDIT_PARTS).toBe(PLANNER_MAX_BULK_EDIT_PARTS)
    expect(MAX_BULK_EDIT_PREVIEW_IDS).toBe(PLANNER_MAX_BULK_EDIT_PREVIEW_IDS)
    const bulkPreviewQuery = object(definitions.bulkEditPreviewQuery)
    expect(bulkPreviewQuery.required).toEqual(['kind', 'scope'])
    expect(bulkPreviewQuery.additionalProperties).toBe(false)
    expect(object(object(bulkPreviewQuery.properties).kind).const).toBe(
      'bulk-edit-preview',
    )
    const bulkScope = object(object(bulkPreviewQuery.properties).scope)
    expect(bulkScope.additionalProperties).toBe(false)
    expect(Object.keys(object(bulkScope.properties))).toEqual([
      'partIds',
      'groupId',
      'includeDescendants',
      'nameFilter',
    ])
    expect(object(object(bulkScope.properties).partIds).maxItems).toBe(
      MAX_BULK_EDIT_PARTS,
    )
    expect(
      object(
        object(object(object(bulkScope.properties).nameFilter).properties).kind,
      ).enum,
    ).toEqual([...PLANNER_BULK_NAME_FILTER_KINDS])
    expect(inspect.inputSchema.description).toContain('bulk-edit-preview')
    expect(MAX_SIMPLIFY_PREVIEW_PARTS).toBe(512)
    expect(MAX_SIMPLIFY_PAGE_BYTES).toBe(4000)
    expect(MAX_PREVIEW_BATCH_PARTS).toBe(64)
    expect(MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS).toBe(512)
    expect(MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES).toBe(4000)
    const primitiveSegmentsPreviewQuery = object(
      definitions.primitiveSegmentsPreviewQuery,
    )
    expect(primitiveSegmentsPreviewQuery.required).toEqual(['kind', 'segments'])
    expect(primitiveSegmentsPreviewQuery.additionalProperties).toBe(false)
    expect(
      object(object(primitiveSegmentsPreviewQuery.properties).kind).const,
    ).toBe('primitive-segments-preview')
    expect(
      object(object(primitiveSegmentsPreviewQuery.properties).groupId).$ref,
    ).toBe('#/$defs/referenceId')
    expect(
      object(object(primitiveSegmentsPreviewQuery.properties).partId).$ref,
    ).toBe('#/$defs/referenceId')
    expect(
      object(object(primitiveSegmentsPreviewQuery.properties).includeDescendants)
        .type,
    ).toBe('boolean')
    expect(
      object(object(primitiveSegmentsPreviewQuery.properties).segments).enum,
    ).toEqual([8, 16, 32])
    expect(
      object(object(primitiveSegmentsPreviewQuery.properties).cursor).$ref,
    ).toBe('#/$defs/inspectionCursor')
    expect(
      object(object(primitiveSegmentsPreviewQuery.properties).batched).type,
    ).toBe('boolean')
    expect(primitiveSegmentsPreviewQuery.description).toContain('batched:true')
    expect(primitiveSegmentsPreviewQuery.description).toContain('skipReasonCounts')
    expect(Object.keys(object(primitiveSegmentsPreviewQuery.properties))).toEqual([
      'kind',
      'groupId',
      'partId',
      'includeDescendants',
      'segments',
      'batched',
      'cursor',
    ])
    expect(inspect.description).toContain('primitive-segments-preview')
    expect(inspect.inputSchema.description).toContain(
      'primitive-segments-preview',
    )
    const weldPreviewQuery = object(definitions.weldPreviewQuery)
    expect(weldPreviewQuery.required).toEqual([
      'kind',
      'baseRevision',
      'command',
    ])
    expect(weldPreviewQuery.additionalProperties).toBe(false)
    expect(object(object(weldPreviewQuery.properties).kind).const).toBe(
      'weld-preview',
    )
    expect(object(object(weldPreviewQuery.properties).command)).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['type', 'partIds', 'destinationId'],
    })
    expect(
      object(
        object(object(weldPreviewQuery.properties).command).properties,
      ).type,
    ).toMatchObject({ const: 'weld-parts' })
    expect(weldPreviewQuery.description).toContain('blockers')
    expect(weldPreviewQuery.description).toContain('worker-unavailable')
    expect(inspect.description).toContain('weld-preview')
    expect(inspect.inputSchema.description).toContain('weld-preview')
    expect(MAX_GEOMETRY_CANDIDATES).toBe(64)
    expect(MAX_GEOMETRY_PAGE_BYTES).toBe(4000)
    expect(MAX_GEOMETRY_PAIR_CHECKS).toBe(100_000)
    expect(MAX_CHANGE_JOURNAL_ENTRIES).toBe(128)
    expect(MAX_CHANGE_JOURNAL_BYTES).toBe(256 * 1024)
    expect(MAX_CHANGE_ENTRY_BYTES).toBe(64 * 1024)
    expect(MAX_CHANGES_PAGE_BYTES).toBe(4000)
    expect(
      object(object(definitions.intersectionsQuery).properties).nodeIds,
    ).toMatchObject({
      type: 'array',
      items: { $ref: '#/$defs/referenceId' },
    })
    const cursor = object(definitions.inspectionCursor)
    expect(cursor.required).toEqual(['revision', 'offset'])
    expect(object(cursor.properties).offset).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(cursor.properties).token).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 256,
    })
    const referenceId = object(definitions.referenceId)
    expect(referenceId.minLength).toBe(1)
    expect(referenceId.pattern).toBe('\\S')
  })

  it('mirrors the canonical envelope limits', () => {
    const schema = applyEditsSchema()
    const properties = object(schema.properties)
    expect(schema.additionalProperties).toBe(false)
    expect(object(properties.dslVersion).type).toBe('integer')
    expect(object(properties.dslVersion).const).toBe(EDIT_DSL_VERSION)

    const revision = object(properties.baseRevision)
    expect(revision.type).toBe('integer')
    expect(revision.minimum).toBe(0)
    expect(revision.maximum).toBe(Number.MAX_SAFE_INTEGER)

    const label = object(properties.label)
    expect(label.type).toBe('string')
    expect(label.minLength).toBe(1)
    expect(label.maxLength).toBe(MAX_BATCH_LABEL_LENGTH)

    const compactResult = object(properties.includeCompactResult)
    expect(compactResult.type).toBe('boolean')
    expect(compactResult.description).toContain('compact')

    const previewDigest = object(properties.previewDigest)
    expect(previewDigest.type).toBe('string')
    expect(previewDigest.pattern).toBe('^[0-9a-f]{64}$')
    expect(previewDigest.description).toContain('recomputed')

    const commands = object(properties.commands)
    expect(commands.type).toBe('array')
    expect(commands.minItems).toBe(1)
    expect(commands.maxItems).toBe(MAX_BATCH_COMMANDS)
  })

  it('documents every command with canonical kinds and limits', () => {
    expect(commandTypes()).toEqual([
      'addPart',
      'transformPart',
      'createGroup',
      'reparentNode',
      'transformGroup',
      'setWorldTransform',
      'rotateGroup',
      'rotateNode',
      'lookAt',
      'offsetAlongAxis',
      'fitBetween',
      'attachToNode',
      'placeOnFace',
      'distributeAlongAxis',
      'rotateAroundPoint',
      'alignAxis',
      'resizePart',
      'setPart',
      'setPivot',
      'deletePart',
      'duplicatePart',
      'fillFace',
      'createClip',
      'updateClip',
      'deleteClip',
      'setKey',
      'moveKey',
      'deleteKey',
      'setPropertyKey',
      'replacePropertyKeys',
      'deletePropertyKey',
      'deletePropertyTrack',
      'createLamp',
      'patchLamp',
      'attachLamp',
      'aimLamp',
      'convertLegacyLight',
      'deleteLamp',
      'makeFacePaintable',
      'drawFaceShape',
      'setGroupPivot',
      'captureSharedRig',
      'clearSharedRig',
      'bindSkin',
      'setSkinWeights',
      'bindProceduralChain',
      'transferWeights',
      'replaceComponent',
      'exchangeWeightedModule',
      'closeLoop',
      'repeatNodeTracks',
      'setEdgeLength',
      'setFaceShading',
      'cutFace',
      'bevelEdge',
      'transformParts',
      'groupParts',
      'weldParts',
      'linearArray',
      'radialArray',
      'radialGroupArray',
      'mirrorGroup',
      'scatterParts',
      'createArc',
      'latheProfile',
      'sweepProfile',
      'recolorFaces',
      'remapSolidPalette',
      'paintGradient',
      'paintStripes',
      'createMaterial',
      'updateMaterial',
      'deleteMaterial',
      'assignMaterial',
      'detachMaterial',
      'animateRotation',
      'animateOrbit',
      'animateOscillate',
      'animatePulse',
      'simplifyParts',
      'packParts',
      'setPrimitiveSegments',
      'moveVertices',
      'pullFace',
      'insetFace',
      'alignParts',
      'setDimensions',
      'loftProfile',
      'createPaintSheet',
      'setMetadata',
      'projectUv',
      'transformUv',
      'setAssetProfile',
      'setSheetLayout',
      'createSocket',
      'saveCamera',
      'setPresentation',
      'drawFaceShapes',
      'paintPattern',
      'industrialPanels',
      'duplicateGroup',
      'instanceGroup',
      'makeUnique',
      'refreshInstances',
      'setInstanceMaterialOverride',
      'setInstancePaintOverride',
      'clearInstancePaintOverride',
      'allocateFaceRegion',
      'randomizeVertices',
      'taperPart',
      'bendPart',
      'twistPart',
      'shearPart',
      'smoothPart',
      'displacePart',
      'subdividePart',
      'shellPart',
      'conformPart',
      'bridgeLoops',
      'connectPoints',
      'distributeDetails',
      'extrudeProfile',
      'panelizeQuad',
      'wrapAround',
      'addMesh',
      'createShape',
      'updateAnnularRecipe',
      'updateLongitudinalLoft',
      'bakeRecipe',
      'updateRadialAssembly',
      'createSurface',
      'createPairedControlSurfaces',
      'deleteGroup',
      'bulkEditParts',
      'detailPreset',
      'snapSockets',
      'generateHeightFromPaint',
      'drawHeightShape',
      'setReliefStrength',
      'setReliefEnabled',
      'removeRelief',
      'setCameraKey',
      'replaceCameraKeys',
      'moveCameraKey',
      'deleteCameraKey',
      'bindCamera',
      'detachCamera',
      'remapClipTime',
      'createBezierRoute',
      'modifyBezierRoute',
      'deleteBezierRoute',
      'createPathConstraint',
      'modifyPathConstraint',
      'deletePathConstraint',
      'createCameraRig',
      'modifyCameraRig',
      'deleteCameraRig',
      'bakeCameraRig',
      'bakePathConstraints',
      'applyArtProfile',
      'createSupportedAperture',
      'bindCurvedArmor',
      'reflowCurvedArmor',
      'detachCurvedArmor',
      'pinCurvedArmor',
      'setAnimationLayerMuted',
      'bakeAnimationLayers',
      'setScalarCurveHandle',
    ])

    const definitions = schemaDefinitions()
    expect(object(definitions.refreshInstances).description).toContain(
      'mapped slot pixels',
    )
    expect(object(definitions.refreshInstances).description).toContain(
      'named-material bindings',
    )
    const placementItems = object(
      object(object(definitions.instanceGroup).properties).placements,
    ).items as Record<string, unknown>
    expect(object(object(placementItems).properties).materialOverrides).toMatchObject({
      type: 'object',
    })
    expect(
      object(object(object(placementItems).properties).materialOverrides)
        .additionalProperties,
    ).toMatchObject({ type: 'string', minLength: 1 })
    const setPresentation = object(definitions.setPresentation)
    const setProps = object(setPresentation.properties)
    expect(Object.keys(setProps)).toEqual([
      'type',
      'background',
      'ditheredLighting',
      'antialias',
      'outlines',
      'glow',
      'ambient',
      'directional',
      'grain',
      'directionSpace',
      'pointLights',
      'defaultCameraId',
      'outputCameraId',
      'orderedFog',
      'localFogVolumes',
      'cinematicTone',
      'contactAO',
      'seededParticles',
    ])
    const saveCameraProps = object(object(definitions.saveCamera).properties)
    expect(Object.keys(saveCameraProps)).toEqual([
      'type',
      'cameraId',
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
      'attachmentNodeId',
      'attachmentOffset',
      'attachmentSpace',
      'attachmentRotation',
      'aimNodeId',
      'aimOffset',
      'aimSpace',
      'aimRollDegrees',
      'replace',
      'remove',
    ])
    expect(object(saveCameraProps.shift)).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y'],
    })
    expect(object(saveCameraProps.attachmentSpace).enum).toEqual([
      'local',
      'world',
    ])
    expect(object(saveCameraProps.aimSpace).enum).toEqual(['local', 'world'])
    const ambientVariants = object(setProps.ambient).oneOf as Array<Record<string, unknown>>
    expect(object(ambientVariants[0]).required).toEqual(['color', 'intensity'])
    expect(object(ambientVariants[0]).additionalProperties).toBe(false)
    expect(object(ambientVariants[1])).toEqual({ type: 'null' })
    const directionalVariants = object(setProps.directional).oneOf as Array<Record<string, unknown>>
    expect(object(directionalVariants[0]).required).toEqual([
      'color',
      'intensity',
      'direction',
    ])
    expect(object(object(directionalVariants[0]).properties).direction).toMatchObject({
      $ref: '#/$defs/vec3',
    })
    expect(object(directionalVariants[1])).toEqual({ type: 'null' })
    const grainVariants = object(setProps.grain).oneOf as Array<Record<string, unknown>>
    expect(object(grainVariants[0]).required).toEqual(['cellPx', 'strength', 'bands'])
    expect(object(grainVariants[0]).additionalProperties).toBe(false)
    expect(object(object(grainVariants[0]).properties).cellPx).toMatchObject({ type: 'number', minimum: 1, maximum: 6 })
    expect(object(object(grainVariants[0]).properties).strength).toMatchObject({ type: 'number', minimum: 0, maximum: 1 })
    expect(object(object(grainVariants[0]).properties).bands).toMatchObject({ type: 'integer', minimum: 2, maximum: 16 })
    expect(object(grainVariants[1])).toEqual({ type: 'null' })
    const spaceVariants = object(setProps.directionSpace).oneOf as Array<Record<string, unknown>>
    expect(object(spaceVariants[0]).enum).toEqual(['world', 'camera'])
    expect(object(spaceVariants[1])).toEqual({ type: 'null' })
    const orderedFogVariants = object(setProps.orderedFog).oneOf as Array<Record<string, unknown>>
    expect(object(orderedFogVariants[0]).additionalProperties).toBe(false)
    expect(object(object(orderedFogVariants[0]).properties).density).toMatchObject({ type: 'number', minimum: 0, maximum: 4 })
    expect(object(object(orderedFogVariants[0]).properties).levels).toMatchObject({ type: 'integer', minimum: 2, maximum: 32 })
    expect(object(orderedFogVariants[1])).toEqual({ type: 'null' })
    const localFogVariants = object(setProps.localFogVolumes).oneOf as Array<Record<string, unknown>>
    expect(object(localFogVariants[0]).additionalProperties).toBe(false)
    expect(object(object(localFogVariants[0]).properties).volumes).toMatchObject({ type: 'array', minItems: 1, maxItems: 4 })
    expect(object(object(object(localFogVariants[0]).properties).tier).enum).toEqual(['marched', 'analytic'])
    expect(object(localFogVariants[1])).toEqual({ type: 'null' })
    const cinematicToneVariants = object(setProps.cinematicTone).oneOf as Array<Record<string, unknown>>
    expect(object(cinematicToneVariants[0]).additionalProperties).toBe(false)
    expect(object(object(cinematicToneVariants[0]).properties).blackPoint).toMatchObject({ type: 'number', minimum: 0, maximum: 0.999 })
    expect(object(object(cinematicToneVariants[0]).properties).exposure).toMatchObject({ type: 'number', minimum: 0, maximum: 32 })
    expect(object(object(cinematicToneVariants[0]).properties).bands).toMatchObject({ type: 'integer', minimum: 2, maximum: 32 })
    expect(object(object(cinematicToneVariants[0]).properties).restCellSize).toMatchObject({ type: 'number', exclusiveMinimum: 0, maximum: 10 })
    expect(object(object(cinematicToneVariants[0]).properties).anchor).toMatchObject({ enum: ['rest', 'screen'] })
    expect(object(object(cinematicToneVariants[0]).properties).localCoupling).toMatchObject({ enum: ['independent', 'legacy'] })
    expect(object(cinematicToneVariants[1])).toEqual({ type: 'null' })
    const seededVariants = object(setProps.seededParticles).oneOf as Array<Record<string, unknown>>
    expect(object(seededVariants[0]).additionalProperties).toBe(false)
    expect(object(object(seededVariants[0]).properties).emitters).toMatchObject({ type: 'array', minItems: 1, maxItems: 32 })
    expect(object(object(seededVariants[0]).properties).maxLiveParticles).toMatchObject({ type: 'integer', minimum: 0, maximum: 1024 })
    const seededEmitter = object(object(object(object(seededVariants[0]).properties).emitters).items)
    expect(seededEmitter.additionalProperties).toBe(false)
    expect(seededEmitter.required).toEqual(['id'])
    expect(object(object(seededEmitter.properties).preset).enum).toEqual(['dust', 'exhaust', 'haze'])
    expect(object(object(seededEmitter.properties).shape).enum).toEqual(['point', 'sphere', 'box'])
    expect(object(object(seededEmitter.properties).spawnRate).type).toBe('number')
    expect(object(object(seededEmitter.properties).spawnRate).maximum).toBe(256)
    expect(object(object(seededEmitter.properties).lifetimeSeconds).maximum).toBe(30)
    expect(object(object(seededEmitter.properties).drag).maximum).toBe(20)
    expect(object(object(seededEmitter.properties).peakAlpha).maximum).toBe(1)
    expect(object(object(seededEmitter.properties).startSize).exclusiveMinimum).toBe(0)
    expect(object(object(seededEmitter.properties).seed).maximum).toBe(4294967295)
    expect(object(object(seededEmitter.properties).seed).type).toBe('integer')
    expect(object(seededVariants[1])).toEqual({ type: 'null' })
    expect((setPresentation.anyOf as Array<Record<string, unknown>>).map((e) => object(e).required)).toContainEqual(['grain'])
    expect((setPresentation.anyOf as Array<Record<string, unknown>>).map((e) => object(e).required)).toContainEqual(['directionSpace'])
    expect((setPresentation.anyOf as Array<Record<string, unknown>>).map((e) => object(e).required)).toContainEqual(['orderedFog'])
    expect((setPresentation.anyOf as Array<Record<string, unknown>>).map((e) => object(e).required)).toContainEqual(['localFogVolumes'])
    expect((setPresentation.anyOf as Array<Record<string, unknown>>).map((e) => object(e).required)).toContainEqual(['cinematicTone'])
    expect((setPresentation.anyOf as Array<Record<string, unknown>>).map((e) => object(e).required)).toContainEqual(['seededParticles'])
    expect(setPresentation.description).toContain('ambient/directional lighting')
    const addPart = object(definitions.addPart)
    expect(addPart.required).toEqual(['type', 'primitive', 'position'])
    expect(object(object(addPart.properties).primitive).enum).toEqual([
      ...PRIMITIVE_KINDS,
    ])
    expect(object(object(addPart.properties).type).const).toBe('add-part')
    expect(object(object(addPart.properties).name).$ref).toBe(
      '#/$defs/clipName',
    )
    expect(object(object(addPart.properties).baseColor).$ref).toBe(
      '#/$defs/color',
    )
    expect(object(object(addPart.properties).parentGroupId).oneOf).toEqual([
      { $ref: '#/$defs/referenceId' },
      { type: 'null' },
    ])
    expect(object(object(addPart.properties).segments).enum).toEqual([
      8, 16, 32,
    ])
    expect(addPart.required).not.toContain('segments')

    const transformPart = object(definitions.transformPart)
    expect(transformPart.required).toEqual(['type', 'partId'])
    expect((transformPart.anyOf as JsonObject[]).map((entry) => entry.required)).toEqual([
      ['position'],
      ['rotation'],
      ['scale'],
    ])
    expect(object(object(transformPart.properties).type).const).toBe(
      'transform-part',
    )

    const createGroup = object(definitions.createGroup)
    expect(createGroup.required).toEqual(['type', 'groupId', 'name'])
    expect(object(object(createGroup.properties).type).const).toBe(
      'create-group',
    )
    expect(object(object(createGroup.properties).groupId).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(createGroup.properties).parentGroupId).oneOf).toEqual([
      { $ref: '#/$defs/referenceId' },
      { type: 'null' },
    ])

    const reparentNode = object(definitions.reparentNode)
    expect(reparentNode.required).toEqual([
      'type',
      'nodeId',
      'parentGroupId',
    ])
    expect(object(object(reparentNode.properties).type).const).toBe(
      'reparent-node',
    )
    expect(object(object(reparentNode.properties).nodeId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(reparentNode.properties).parentGroupId).oneOf).toEqual([
      { $ref: '#/$defs/referenceId' },
      { type: 'null' },
    ])

    const transformGroup = object(definitions.transformGroup)
    expect(transformGroup.required).toEqual(['type', 'groupId'])
    expect(object(object(transformGroup.properties).type).const).toBe(
      'transform-group',
    )
    expect(
      (transformGroup.anyOf as JsonObject[]).map((entry) => entry.required),
    ).toEqual([['position'], ['rotation'], ['scale']])

    const resizePart = object(definitions.resizePart)
    expect(resizePart.required).toEqual(['type', 'partId', 'axis', 'factor'])
    expect(object(object(resizePart.properties).axis).enum).toEqual([
      'x',
      'y',
      'z',
    ])
    const factor = object(object(resizePart.properties).factor)
    expect(factor.minimum).toBe(MIN_RESIZE_FACTOR)
    expect(factor.maximum).toBe(MAX_RESIZE_FACTOR)

    const fillFace = object(definitions.fillFace)
    expect(fillFace.required).toEqual(['type', 'color'])
    expect(object(object(fillFace.properties).type).const).toBe('fill-face')
    expect((fillFace.anyOf as JsonObject[]).map((entry) => entry.required)).toEqual([
      ['faceId'],
      ['faceRef'],
    ])
    const fillFaceRef = object(object(fillFace.properties).faceRef)
    expect(fillFaceRef.required).toEqual(['partId', 'name'])
    expect(fillFaceRef.additionalProperties).toBe(false)

    const setPart = object(definitions.setPart)
    expect(setPart.required).toEqual(['type', 'partId'])
    expect((setPart.anyOf as JsonObject[]).map((entry) => entry.required)).toEqual([
      ['name'],
      ['baseColor'],
    ])
    expect(object(object(setPart.properties).type).const).toBe('set-part')
    expect(object(object(setPart.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(setPart.properties).baseColor).$ref).toBe(
      '#/$defs/color',
    )

    const setPivot = object(definitions.setPivot)
    expect(setPivot.required).toEqual(['type', 'partId', 'pivot'])
    expect(object(object(setPivot.properties).type).const).toBe('set-pivot')
    expect(object(object(setPivot.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(setPivot.properties).pivot).$ref).toBe('#/$defs/vec3')
    expect(setPivot.description).toContain('set-key')

    const deletePart = object(definitions.deletePart)
    expect(deletePart.required).toEqual(['type', 'partId'])
    expect(object(object(deletePart.properties).type).const).toBe('delete-part')
    expect(object(object(deletePart.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )

    const duplicatePart = object(definitions.duplicatePart)
    expect(duplicatePart.required).toEqual([
      'type',
      'partId',
      'newPartId',
    ])
    expect(object(object(duplicatePart.properties).type).const).toBe(
      'duplicate-part',
    )
    expect(object(object(duplicatePart.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(duplicatePart.properties).newPartId).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(duplicatePart.properties).mirrorAxis).toEqual({
      enum: ['x', 'y', 'z'],
    })

    const stableId = object(definitions.stableId)
    expect(stableId.maxLength).toBe(MAX_STABLE_ID_LENGTH)
    expect(stableId.pattern).toBe('^[A-Za-z0-9][A-Za-z0-9._-]*$')

    const referenceId = object(definitions.referenceId)
    expect(referenceId.minLength).toBe(1)
    expect(referenceId.pattern).toBe('\\S')

    const clipName = object(definitions.clipName)
    expect(clipName.maxLength).toBe(MAX_CLIP_NAME_LENGTH)
    expect(clipName.pattern).toBe('\\S')

    const color = object(definitions.color)
    expect(color.minItems).toBe(4)
    expect(color.maxItems).toBe(4)
    const channel = object(color.items)
    expect(channel.type).toBe('integer')
    expect(channel.minimum).toBe(0)
    expect(channel.maximum).toBe(255)

    const createClip = object(definitions.createClip)
    expect(createClip.required).toEqual(['type', 'clipId', 'name'])
    expect(object(object(createClip.properties).type).const).toBe('create-clip')
    expect(object(object(createClip.properties).endFrame)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    expect(object(object(createClip.properties).loop).type).toBe('boolean')

    const updateClip = object(definitions.updateClip)
    expect(updateClip.required).toEqual(['type', 'clipId'])
    expect((updateClip.anyOf as JsonObject[]).map((entry) => entry.required)).toEqual([
      ['name'],
      ['endFrame'],
      ['loop'],
      ['capturePoseId', 'poseName', 'poseFrame'],
    ])

    const deleteClip = object(definitions.deleteClip)
    expect(deleteClip.required).toEqual(['type', 'clipId'])

    const setKey = object(definitions.setKey)
    expect(setKey.required).toEqual([
      'type',
      'clipId',
      'nodeId',
      'frame',
      'position',
      'rotation',
    ])
    expect(object(object(setKey.properties).rotation).$ref).toBe(
      '#/$defs/poseRotation',
    )
    expect(object(object(setKey.properties).scale).$ref).toBe('#/$defs/vec3')
    expect(setKey.required).not.toContain('scale')
    expect(setKey.description).toContain('rest scale')
    expect(object(object(setKey.properties).frame)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    })
    const poseRotation = object(definitions.poseRotation)
    expect(poseRotation.required).toEqual(['x', 'y', 'z', 'w'])
    expect(poseRotation.description).toContain('greater than')

    const moveKey = object(definitions.moveKey)
    expect(moveKey.required).toEqual([
      'type',
      'clipId',
      'nodeId',
      'fromFrame',
      'toFrame',
    ])
    const deleteKey = object(definitions.deleteKey)
    expect(deleteKey.required).toEqual(['type', 'clipId', 'nodeId', 'frame'])

    const makeFacePaintable = object(definitions.makeFacePaintable)
    expect(makeFacePaintable.required).toEqual(['type'])
    expect(object(object(makeFacePaintable.properties).faceId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(
      (makeFacePaintable.anyOf as JsonObject[]).map((entry) => entry.required),
    ).toEqual([['faceId'], ['faceRef']])
    const paintableFaceRef = object(object(makeFacePaintable.properties).faceRef)
    expect(paintableFaceRef.required).toEqual(['partId', 'name'])
    expect(paintableFaceRef.additionalProperties).toBe(false)

    const drawFaceShape = object(definitions.drawFaceShape)
    const variants = drawFaceShape.oneOf as JsonObject[]
    expect(variants).toHaveLength(2)
    expect(object(object(variants[0].properties).kind).enum).toEqual([
      'line',
      'rectangle',
      'filled-rectangle',
      'filled-ellipse',
    ])
    expect(object(object(variants[1].properties).kind).enum).toEqual([
      'line',
      'rectangle',
      'filled-rectangle',
      'filled-ellipse',
    ])
    expect(object(object(variants[0].properties).start).$ref).toBe(
      '#/$defs/imagePoint',
    )
    expect(object(object(variants[0].properties).space).const).toBe('image')
    expect(variants[0].required).not.toContain('space')
    expect(object(object(variants[1].properties).start).$ref).toBe(
      '#/$defs/facePoint',
    )
    expect(object(object(variants[1].properties).space).const).toBe('face')
    expect(variants[1].required).toContain('space')

    const setGroupPivot = object(definitions.setGroupPivot)
    expect(setGroupPivot.required).toEqual(['type', 'groupId', 'pivot'])
    expect(object(object(setGroupPivot.properties).type).const).toBe(
      'set-group-pivot',
    )
    expect(object(object(setGroupPivot.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(setGroupPivot.properties).pivot).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(setGroupPivot.description).toContain('keyed-target')

    const captureSharedRig = object(definitions.captureSharedRig)
    expect(captureSharedRig.required).toEqual([
      'type',
      'rootGroupId',
      'exportNamespace',
    ])
    expect(object(object(captureSharedRig.properties).type).const).toBe(
      'capture-shared-rig',
    )
    expect(object(object(captureSharedRig.properties).rootGroupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(
      object(object(captureSharedRig.properties).exportNamespace).$ref,
    ).toBe('#/$defs/rigNamespace')
    expect(object(object(captureSharedRig.properties).replace).type).toBe(
      'boolean',
    )
    expect(captureSharedRig.required).not.toContain('replace')
    expect(captureSharedRig.description).toContain('shared-rig-exists')
    const rigNamespace = object(definitions.rigNamespace)
    expect(rigNamespace.pattern).toBe('^[a-z][a-z0-9_]*$')

    const clearSharedRig = object(definitions.clearSharedRig)
    expect(clearSharedRig.required).toEqual(['type'])
    expect(object(object(clearSharedRig.properties).type).const).toBe(
      'clear-shared-rig',
    )
    expect(Object.keys(object(clearSharedRig.properties))).toEqual(['type'])

    const closeLoop = object(definitions.closeLoop)
    expect(closeLoop.required).toEqual(['type', 'clipId'])
    expect(object(object(closeLoop.properties).type).const).toBe('close-loop')
    expect(object(object(closeLoop.properties).clipId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(closeLoop.description).toContain('clip-not-looping')

    const setEdgeLength = object(definitions.setEdgeLength)
    expect(setEdgeLength.required).toEqual([
      'type',
      'partId',
      'vertexIds',
      'length',
    ])
    expect(object(object(setEdgeLength.properties).type).const).toBe(
      'set-edge-length',
    )
    expect(object(object(setEdgeLength.properties).vertexIds).maxItems).toBe(2)
    expect(object(object(setEdgeLength.properties).length).type).toBe('number')

    const setFaceShading = object(definitions.setFaceShading)
    expect(setFaceShading.required).toEqual(['type', 'partId', 'smoothShading'])
    expect(object(object(setFaceShading.properties).type).const).toBe(
      'set-face-shading',
    )
    expect(setFaceShading.required).not.toContain('faceIds')
    expect(object(object(setFaceShading.properties).faceIds).minItems).toBe(1)

    const cutFace = object(definitions.cutFace)
    expect(cutFace.required).toEqual([
      'type',
      'partId',
      'faceId',
      'direction',
      'fraction',
    ])
    expect(object(object(cutFace.properties).type).const).toBe('cut-face')
    expect(object(object(cutFace.properties).direction).enum).toEqual([0, 1])
    expect(object(object(cutFace.properties).fraction).minimum).toBe(0.05)
    expect(object(object(cutFace.properties).fraction).maximum).toBe(0.95)

    const bevelEdge = object(definitions.bevelEdge)
    expect(bevelEdge.required).toEqual([
      'type',
      'partId',
      'vertexIds',
      'width',
      'segments',
    ])
    expect(object(object(bevelEdge.properties).type).const).toBe('bevel-edge')
    expect(object(object(bevelEdge.properties).segments).enum).toEqual([
      1, 2, 3,
    ])
    expect(object(object(bevelEdge.properties).width).type).toBe('number')

    const transformParts = object(definitions.transformParts)
    expect(transformParts.required).toEqual(['type', 'partIds'])
    expect(object(object(transformParts.properties).type).const).toBe(
      'transform-parts',
    )
    expect(
      (transformParts.anyOf as JsonObject[]).map((entry) => entry.required),
    ).toEqual([['translation'], ['rotation'], ['scale']])
    expect(object(object(transformParts.properties).partIds).minItems).toBe(1)
    expect(object(object(transformParts.properties).translation).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(object(object(transformParts.properties).rotation).$ref).toBe(
      '#/$defs/quaternion',
    )
    expect(object(object(transformParts.properties).scale).$ref).toBe(
      '#/$defs/positiveScale',
    )
    expect(transformParts.description).toContain('transform-not-representable')

    const groupParts = object(definitions.groupParts)
    expect(groupParts.required).toEqual([
      'type',
      'partIds',
      'groupId',
      'name',
    ])
    expect(object(object(groupParts.properties).type).const).toBe('group-parts')
    expect(object(object(groupParts.properties).groupId).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(groupParts.properties).name).$ref).toBe(
      '#/$defs/clipName',
    )
    expect(object(object(groupParts.properties).partIds).minItems).toBe(1)
    expect(groupParts.description).toContain('world placement')

    const weldParts = object(definitions.weldParts)
    expect(weldParts.required).toEqual([
      'type',
      'partIds',
      'destinationId',
    ])
    expect(object(object(weldParts.properties).type).const).toBe('weld-parts')
    expect(object(object(weldParts.properties).destinationId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(weldParts.properties).partIds).minItems).toBe(1)
    expect(weldParts.description).toContain('single-sided')

    const linearArray = object(definitions.linearArray)
    expect(linearArray.required).toEqual([
      'type',
      'partId',
      'offset',
      'count',
      'idPrefix',
    ])
    expect(object(object(linearArray.properties).type).const).toBe(
      'linear-array',
    )
    expect(object(object(linearArray.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(linearArray.properties).offset).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(object(object(linearArray.properties).idPrefix).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(linearArray.properties).count)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
    })
    expect(object(object(linearArray.properties).includeSource).type).toBe(
      'boolean',
    )
    expect(linearArray.description).toContain('expansion-budget-exceeded')

    const radialArray = object(definitions.radialArray)
    expect(radialArray.required).toEqual([
      'type',
      'partId',
      'axis',
      'pivot',
      'sweepDegrees',
      'count',
      'idPrefix',
    ])
    expect(object(object(radialArray.properties).type).const).toBe(
      'radial-array',
    )
    expect(object(object(radialArray.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(radialArray.properties).pivot).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(object(object(radialArray.properties).idPrefix).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(radialArray.properties).axis).enum).toEqual([
      'x',
      'y',
      'z',
    ])
    expect(object(object(radialArray.properties).sweepDegrees)).toMatchObject({
      type: 'number',
      minimum: -360,
      maximum: 360,
    })
    expect(object(object(radialArray.properties).count)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
    })
    expect(object(object(radialArray.properties).alignRotation).type).toBe(
      'boolean',
    )
    expect(object(object(radialArray.properties).phaseDegrees).type).toBe(
      'number',
    )
    expect(radialArray.description).toContain('expansion-budget-exceeded')
    expect(radialArray.description).toContain('seam')

    const radialGroupArray = object(definitions.radialGroupArray)
    expect(radialGroupArray.required).toEqual([
      'type',
      'groupId',
      'axis',
      'pivot',
      'sweepDegrees',
      'count',
      'idPrefix',
    ])
    expect(object(object(radialGroupArray.properties).type).const).toBe(
      'radial-group-array',
    )
    expect(object(object(radialGroupArray.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(radialGroupArray.properties).pivot).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(object(object(radialGroupArray.properties).idPrefix).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(radialGroupArray.properties).axis).enum).toEqual([
      'x',
      'y',
      'z',
    ])
    expect(object(object(radialGroupArray.properties).sweepDegrees)).toMatchObject({
      type: 'number',
      minimum: -360,
      maximum: 360,
    })
    expect(object(object(radialGroupArray.properties).count)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
    })
    expect(object(object(radialGroupArray.properties).alignRotation).type).toBe(
      'boolean',
    )
    expect(object(object(radialGroupArray.properties).includeSource).type).toBe(
      'boolean',
    )
    expect(object(object(radialGroupArray.properties).linked).type).toBe(
      'boolean',
    )
    expect(radialGroupArray.description).toContain('expansion-budget-exceeded')
    expect(radialGroupArray.description).toContain('seam')

    const mirrorGroup = object(definitions.mirrorGroup)
    expect(mirrorGroup.required).toEqual(['type', 'groupId', 'axis', 'idPrefix'])
    expect(object(object(mirrorGroup.properties).type).const).toBe(
      'mirror-group',
    )
    expect(object(object(mirrorGroup.properties).groupId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(mirrorGroup.properties).axis).enum).toEqual([
      'x',
      'y',
      'z',
    ])
    expect(object(object(mirrorGroup.properties).idPrefix).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(mirrorGroup.properties).name).$ref).toBe(
      '#/$defs/clipName',
    )
    expect(mirrorGroup.description).toContain('expansion-budget-exceeded')
    expect(mirrorGroup.description).toContain('Shared Rig')
    expect(mirrorGroup.description).toContain('parent space')

    const scatterParts = object(definitions.scatterParts)
    expect(scatterParts.required).toEqual([
      'type',
      'partId',
      'idPrefix',
      'seed',
      'bounds',
      'count',
    ])
    expect(object(object(scatterParts.properties).type).const).toBe(
      'scatter-parts',
    )
    expect(object(object(scatterParts.properties).partId).$ref).toBe(
      '#/$defs/referenceId',
    )
    expect(object(object(scatterParts.properties).idPrefix).$ref).toBe(
      '#/$defs/stableId',
    )
    expect(object(object(scatterParts.properties).seed)).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 4294967295,
    })
    const scatterBounds = object(object(scatterParts.properties).bounds)
    expect(scatterBounds.required).toEqual(['min', 'max'])
    expect(object(object(scatterBounds.properties).min).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(object(object(scatterBounds.properties).max).$ref).toBe(
      '#/$defs/vec3',
    )
    expect(object(object(scatterParts.properties).count)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_EXPANSION_STEPS_PER_COMMAND,
    })
    for (const rangeField of ['rotationDegrees', 'scaleRange']) {
      const range = object(object(object(scatterParts.properties)[rangeField]))
      expect(range.required).toEqual(['min', 'max'])
      expect(object(object(range.properties).min).type).toBe('number')
      expect(object(object(range.properties).max).type).toBe('number')
    }
    const scatterExclusions = object(object(scatterParts.properties).exclusions)
    expect(scatterExclusions.type).toBe('array')
    expect(scatterExclusions.maxItems).toBe(32)
    expect(object(object(scatterExclusions.items).properties).min).toMatchObject({
      $ref: '#/$defs/vec3',
    })
    expect(scatterParts.description).toContain('mulberry32')
    expect(scatterParts.description).toContain('scatter-placement-failed')
    expect(scatterParts.description).toContain('expansion-budget-exceeded')

    const createArc = object(definitions.createArc)
    expect(createArc.required).toEqual([
      'type',
      'position',
      'radius',
      'tubeRadius',
      'spanDegrees',
      'arcSegments',
      'tubeSegments',
    ])
    expect(object(object(createArc.properties).type).const).toBe('create-arc')
    expect(object(object(createArc.properties).position).$ref).toBe('#/$defs/vec3')
    expect(object(object(createArc.properties).spanDegrees)).toMatchObject({
      type: 'number',
      minimum: -360,
      maximum: 360,
    })
    expect(object(object(createArc.properties).arcSegments)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 256,
    })
    expect(object(object(createArc.properties).tubeSegments)).toMatchObject({
      type: 'integer',
      minimum: 3,
      maximum: 64,
    })
    expect(createArc.description).toContain('expansion-budget-exceeded')
    expect(createArc.description).toContain('seam')

    const latheProfile = object(definitions.latheProfile)
    expect(latheProfile.required).toEqual([
      'type',
      'position',
      'profile',
      'segments',
    ])
    expect(object(object(latheProfile.properties).type).const).toBe('lathe-profile')
    expect(object(object(latheProfile.properties).position).$ref).toBe('#/$defs/vec3')
    expect(object(object(latheProfile.properties).segments)).toMatchObject({
      type: 'integer',
      minimum: 3,
      maximum: 256,
    })
    expect(object(object(latheProfile.properties).profile)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: 64,
    })
    expect(latheProfile.description).toContain('expansion-budget-exceeded')
    expect(latheProfile.description).toContain('seam')

    const sweepProfile = object(definitions.sweepProfile)
    expect(sweepProfile.required).toEqual([
      'type',
      'position',
      'path',
      'section',
    ])
    expect(object(object(sweepProfile.properties).type).const).toBe('sweep-profile')
    expect(object(object(sweepProfile.properties).position).$ref).toBe('#/$defs/vec3')
    expect(object(object(sweepProfile.properties).path)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: 64,
    })
    expect(object(object(sweepProfile.properties).section)).toMatchObject({
      type: 'array',
      minItems: 3,
      maxItems: 32,
    })
    expect(sweepProfile.description).toContain('expansion-budget-exceeded')
    expect(sweepProfile.description).toContain('parallel-transport')
    expect(sweepProfile.description).toContain('seam')

    const recolorFaces = object(definitions.recolorFaces)
    expect(recolorFaces.required).toEqual(['type', 'selector', 'color'])
    expect(object(object(recolorFaces.properties).type).const).toBe('recolor-faces')
    expect(object(object(recolorFaces.properties).color).$ref).toBe('#/$defs/color')
    const selector = object(object(recolorFaces.properties).selector)
    expect(selector.type).toBe('object')
    expect(selector.additionalProperties).toBe(false)
    const selectorProps = object(selector.properties)
    expect(object(selectorProps.faceIds)).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 4096,
    })
    expect(recolorFaces.description).toContain('face-selector-too-large')
    expect(recolorFaces.description).toContain('fill-face')

    const paintGradient = object(definitions.paintGradient)
    expect(paintGradient.required).toEqual(['type', 'selector', 'direction', 'stops'])
    expect(object(object(paintGradient.properties).type).const).toBe('paint-gradient')
    expect(object(object(paintGradient.properties).direction).$ref).toBe('#/$defs/vec3')
    expect(object(object(paintGradient.properties).stops)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: 32,
    })
    expect(paintGradient.description).toContain('Math.round')

    const paintStripes = object(definitions.paintStripes)
    expect(paintStripes.required).toEqual(['type', 'selector', 'direction', 'colors', 'period'])
    expect(object(object(paintStripes.properties).type).const).toBe('paint-stripes')
    expect(object(object(paintStripes.properties).colors)).toMatchObject({
      type: 'array',
      minItems: 2,
      maxItems: 32,
    })
    expect(object(object(paintStripes.properties).period)).toMatchObject({
      type: 'number',
      minimum: 0,
      maximum: 1,
    })
    expect(paintStripes.description).toContain('floor((u+phase)/period)')

    const animateRotation = object(definitions.animateRotation)
    expect(animateRotation.required).toEqual([
      'type',
      'clipId',
      'nodeId',
      'axis',
      'turns',
      'startFrame',
      'endFrame',
    ])
    expect(object(object(animateRotation.properties).type).const).toBe('animate-rotation')
    expect(object(object(animateRotation.properties).axis).enum).toEqual(['x', 'y', 'z'])
    expect(object(object(animateRotation.properties).turns)).toMatchObject({
      type: 'number',
      minimum: -512,
      maximum: 512,
    })
    expect(object(object(animateRotation.properties).onConflict).enum).toEqual([
      'reject',
      'overwrite',
    ])
    expect(animateRotation.description).toContain('animate-rotation-conflict')
    expect(animateRotation.description).toContain('shortest-arc')

    const animateOrbit = object(definitions.animateOrbit)
    expect(animateOrbit.required).toEqual([
      'type',
      'clipId',
      'nodeIds',
      'axis',
      'pivot',
      'cycles',
      'startFrame',
      'endFrame',
    ])
    expect(object(object(animateOrbit.properties).type).const).toBe('animate-orbit')
    expect(object(object(animateOrbit.properties).cycles)).toMatchObject({
      type: 'number',
      minimum: -512,
      maximum: 512,
    })
    expect(object(object(animateOrbit.properties).alignRotation).type).toBe('boolean')
    expect(object(object(animateOrbit.properties).onConflict).enum).toEqual([
      'reject',
      'overwrite',
    ])
    expect(animateOrbit.description).toContain('animate-orbit-conflict')
    expect(animateOrbit.description).toContain('animate-total-key-cap')

    const animateOscillate = object(definitions.animateOscillate)
    expect(animateOscillate.required).toEqual([
      'type',
      'clipId',
      'nodeIds',
      'direction',
      'amplitude',
      'cycles',
      'startFrame',
      'endFrame',
    ])
    expect(object(object(animateOscillate.properties).type).const).toBe('animate-oscillate')
    expect(object(object(animateOscillate.properties).cycles)).toMatchObject({
      type: 'number',
      minimum: -128,
      maximum: 128,
    })
    expect(animateOscillate.description).toContain('animate-oscillate-conflict')
    expect(animateOscillate.description).toContain('SAMPLES_PER_CYCLE')

    const animatePulse = object(definitions.animatePulse)
    expect(animatePulse.required).toEqual([
      'type',
      'clipId',
      'nodeIds',
      'amplitude',
      'cycles',
      'startFrame',
      'endFrame',
    ])
    expect(object(object(animatePulse.properties).type).const).toBe('animate-pulse')
    expect(object(object(animatePulse.properties).amplitude).maximum).toBeLessThan(1)
    expect(animatePulse.description).toContain('animate-pulse-conflict')
    expect(animatePulse.description).toContain('invalid-pulse-amplitude')

    const imagePoint = object(definitions.imagePoint)
    const imageX = object(object(imagePoint.properties).x)
    expect(imageX.type).toBe('integer')
    expect(imageX.minimum).toBe(0)
    const facePoint = object(definitions.facePoint)
    const faceX = object(object(facePoint.properties).x)
    expect(faceX.minimum).toBe(0)
    expect(faceX.maximum).toBe(1)

    expect(MIN_QUATERNION_LENGTH).toBeGreaterThan(0)
    expect(MAX_INSPECTION_PAGE_ROWS).toBe(64)

    for (const [defName, value] of Object.entries(definitions)) {
      // extrasRecord is an open record by design; the runtime validator
      // bounds its depth/size/keys (JSON Schema cannot express those).
      if (defName === 'extrasRecord') continue
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const candidate = value as JsonObject
        if (candidate.type === 'object') {
          expect(candidate.additionalProperties).toBe(false)
        }
      }
    }
  })

  it('accepts every representative batch with the TypeScript validator', () => {
    for (const fixture of fixtures.valid) {
      expect(validateEditBatch(fixture.batch), fixture.name).toEqual([])
    }

    const commandNames = new Set(
      fixtures.valid.flatMap((fixture) => {
        const batch = object(fixture.batch)
        return (batch.commands as JsonObject[]).map((command) => command.type)
      }),
    )
    expect([...commandNames].sort()).toEqual([
      'add-part',
      'align-parts',
      'animate-orbit',
      'animate-oscillate',
      'animate-pulse',
      'animate-rotation',
      'assign-material',
      'bevel-edge',
      'bulk-edit-parts',
      'capture-shared-rig',
      'clear-shared-rig',
      'close-loop',
      'create-arc',
      'create-clip',
      'create-group',
      'create-material',
      'create-paint-sheet',
      'create-socket',
      'cut-face',
      'delete-clip',
      'delete-group',
      'delete-key',
      'delete-material',
      'delete-part',
      'detach-material',
      'draw-face-shape',
      'duplicate-part',
      'fill-face',
      'group-parts',
      'inset-face',
      'lathe-profile',
      'linear-array',
      'loft-profile',
      'make-face-paintable',
      'mirror-group',
      'move-key',
      'move-vertices',
      'pack-parts',
      'paint-gradient',
      'paint-stripes',
      'project-uv',
      'pull-face',
      'radial-array',
      'recolor-faces',
      'reparent-node',
      'resize-part',
      'scatter-parts',
      'set-asset-profile',
      'set-dimensions',
      'set-edge-length',
      'set-face-shading',
      'set-group-pivot',
      'set-key',
      'set-metadata',
      'set-part',
      'set-pivot',
      'set-primitive-segments',
      'set-sheet-layout',
      'simplify-parts',
      'snap-sockets',
      'sweep-profile',
      'transform-group',
      'transform-part',
      'transform-parts',
      'transform-uv',
      'update-clip',
      'update-material',
    ])
  })

  it('parses every published modeling example with the actual DSL validator', () => {
    let registry = modelingExamples as unknown as {
      usage?: string
      examples: Array<{ name: string; commands: unknown[] }>
    }
    expect(registry.usage).toContain('baseRevision')
    expect(registry.examples.length).toBe(41)
    for (const recipe of ['emissive-engine', 'unlit-bolts', 'translucent-glass']) {
      expect(registry.examples.map((example) => example.name), recipe).toContain(recipe)
    }
    expect(registry.examples.map((example) => example.name)).toContain(
      'paint-cylinder-side',
    )
    expect(registry.examples.map((example) => example.name)).toContain(
      'indexed-shell-panel',
    )
    expect(registry.examples.map((example) => example.name)).toContain(
      'subdivide-bend-rail',
    )
    expect(registry.examples.map((example) => example.name)).toContain(
      'native-hull-conduit',
    )
    for (const recipe of [
      'dimensioned-cabinet',
      'lamp-on-table-face',
      'fit-brace-between-posts',
      'mirror-wing-detail',
      'radial-bolts-ring',
      'painted-panel-fill',
      'window-pattern-wall',
      'gradient-and-stripes-panels',
      'material-coat-update',
      'pose-world-rotate-lookat',
      'tapered-enclosure',
      'lofted-shell',
      'swept-trim',
      'swept-trim-blocked-view',
      'swept-trim-corrected-view',
    ]) {
      expect(registry.examples.map((example) => example.name), recipe).toContain(recipe)
    }
    for (const galleryName of [
      'gallery-superellipsoid',
      'gallery-capsule',
      'gallery-dome',
      'gallery-ogive',
      'gallery-frustum',
      'gallery-rounded-box',
      'gallery-corner-wedge',
      'gallery-airfoil',
      'gallery-helix',
      'gallery-annular-sector',
      'gallery-torus',
    ]) {
      expect(registry.examples.map((example) => example.name)).toContain(galleryName)
    }
    const names = registry.examples.map((example) => example.name)
    expect(new Set(names).size).toBe(names.length)
    const covered = new Set<string>()
    for (const example of registry.examples) {
      expect(
        validateEditBatch({
          dslVersion: 1,
          baseRevision: 0,
          commands: example.commands,
        }),
        example.name,
      ).toEqual([])
      for (const command of example.commands as Array<{ type: string }>) {
        covered.add(command.type)
      }
    }
    for (const required of [
      'linear-array',
      'loft-profile',
      'sweep-profile',
      'animate-orbit',
      'create-material',
      'assign-material',
      'make-face-paintable',
      'draw-face-shape',
      'animate-rotation',
      'add-mesh',
      'create-shape',
      'create-arc',
      'set-dimensions',
      'taper-part',
      'resize-part',
      'place-on-face',
      'fit-between',
      'mirror-group',
      'radial-array',
      'fill-face',
      'paint-pattern',
      'paint-gradient',
      'paint-stripes',
      'update-material',
      'set-world-transform',
      'rotate-node',
      'look-at',
    ]) {
      expect(covered.has(required), required).toBe(true)
    }
    expect(names).toContain('rotate-child-group')
  })

  it('rejects the malformed modeling-example registry with the actual DSL validator', () => {
    const registry = modelingExamplesInvalid as unknown as {
      examples: Array<{ name: string; commands: unknown[] }>
    }
    for (const example of registry.examples) {
      const issues = validateEditBatch({
        dslVersion: 1,
        baseRevision: 0,
        commands: example.commands,
      })
      expect(issues.length, example.name).toBeGreaterThan(0)
    }
  })

  it('validates every inspection query fixture with the TypeScript contract', () => {
    for (const fixture of queryFixtures.valid) {
      expect(validateInspectionQuery(fixture.query), fixture.name).toEqual([])
    }
    for (const fixture of queryFixtures.invalid) {
      const issues = validateInspectionQuery(fixture.query)
      expect(issues.length, fixture.name).toBeGreaterThan(0)
      for (const expected of fixture.expectedCodes) {
        expect(issues.map((issue) => issue.code), fixture.name).toContain(expected)
      }
    }
  })

  it('rejects every invalid fixture with its documented issue codes', () => {
    for (const fixture of fixtures.invalid) {
      const issues = validateEditBatch(fixture.batch)
      expect(issues.length, fixture.name).toBeGreaterThan(0)
      const codes = issues.map((issue) => issue.code)
      for (const expected of fixture.expectedCodes) {
        expect(codes, fixture.name).toContain(expected)
      }
    }
  })

  it('keeps exact id, revision, label and batch boundaries aligned', () => {
    const maxId = 'a'.repeat(MAX_STABLE_ID_LENGTH)
    expect(
      validateEditBatch({
        dslVersion: 1,
        baseRevision: Number.MAX_SAFE_INTEGER,
        commands: [validResizeCommand(maxId)],
      }),
    ).toEqual([])

    expect(
      validateEditBatch({
        dslVersion: 1,
        baseRevision: Number.MAX_SAFE_INTEGER + 1,
        commands: [validResizeCommand()],
      }).map((issue) => issue.code),
    ).toContain('invalid-revision')

    expect(
      validateEditBatch({
        dslVersion: 1,
        baseRevision: 0,
        commands: [validResizeCommand('a'.repeat(MAX_STABLE_ID_LENGTH + 1))],
      }).map((issue) => issue.code),
    ).toContain('invalid-id')

    expect(
      validateEditBatch({
        dslVersion: 1,
        baseRevision: 0,
        label: 'x'.repeat(MAX_BATCH_LABEL_LENGTH + 1),
        commands: [validResizeCommand()],
      }).map((issue) => issue.code),
    ).toContain('invalid-label')

    expect(
      validateEditBatch({
        dslVersion: 1,
        baseRevision: 0,
        commands: Array.from({ length: MAX_BATCH_COMMANDS + 1 }, () =>
          validResizeCommand(),
        ),
      }).map((issue) => issue.code),
    ).toContain('batch-too-large')
  })
})

describe('canonical scene fixtures', () => {
  it('preserves stable inspection ids, revision and complete face records', () => {
    const scene = sceneInspection as unknown as {
      revision: number
      selection: { partIds: string[]; groupIds: string[]; faceIds: string[] }
      groups: Array<{ id: string }>
      parts: Array<{ id: string; parentGroupId: string | null }>
      faces: Array<{
        id: string
        partId: string
        baseColor: number[]
        textureId: string | null
      }>
    }
    const partIds = new Set(scene.parts.map((part) => part.id))
    const groupIds = new Set(scene.groups.map((group) => group.id))

    expect(scene.revision).toBe(7)
    expect(scene.parts.map((part) => part.id)).toEqual([
      'part-sign',
      'part-wall',
    ])
    expect(scene.faces.map((face) => face.id)).toEqual([
      'part-sign-face-front',
      'part-wall-face-front',
    ])
    for (const face of scene.faces) {
      expect(partIds.has(face.partId)).toBe(true)
      expect(face.baseColor).toHaveLength(4)
    }
    for (const part of scene.parts) {
      if (part.parentGroupId !== null) {
        expect(groupIds.has(part.parentGroupId)).toBe(true)
      }
    }
    expect(scene.selection.partIds).toEqual(['part-sign'])
    expect(scene.selection.faceIds).toEqual(['part-sign-face-front'])
  })

  it('matches the discriminated EditBatchResult shape', () => {
    const success = applySuccess as unknown as {
      ok: true
      revision: number
      affected: { partIds: string[]; faceIds: string[] }
      label: string | null
    }
    expect(success.ok).toBe(true)
    expect(success.revision).toBeGreaterThan(7)
    expect(success.affected.partIds).toEqual([
      'part-box-r7-0',
      'part-sign',
      'part-wall',
    ])
    expect(success.affected.faceIds).toEqual(['part-wall-face-front'])

    const stale = applyStale as unknown as {
      ok: false
      code: string
      revision: number
      issues: unknown[]
    }
    expect(stale.ok).toBe(false)
    expect(stale.code).toBe('stale-revision')
    expect(stale.issues).toEqual([])

    const invalid = applyInvalid as unknown as {
      ok: false
      code: string
      revision: number
      issues: Array<{
        code: string
        path: string
        commandIndex: number | null
        field: string
        message: string
      }>
    }
    expect(invalid.ok).toBe(false)
    expect(invalid.code).toBe('invalid-batch')
    expect(invalid.revision).toBe(7)
    expect(invalid.issues[0]).toMatchObject({
      code: 'unknown-field',
      path: 'commands[0].speed',
      commandIndex: 0,
      field: 'speed',
    })
  })
})
