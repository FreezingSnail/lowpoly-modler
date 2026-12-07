import { describe, expect, it } from 'vitest'

import applyInvalid from '../../src-tauri/crates/modler-mcp/fixtures/apply-invalid-result.json'
import applyStale from '../../src-tauri/crates/modler-mcp/fixtures/apply-stale-result.json'
import applySuccess from '../../src-tauri/crates/modler-mcp/fixtures/apply-success-result.json'
import editBatchFixtures from '../../src-tauri/crates/modler-mcp/fixtures/edit-batches.json'
import sceneInspection from '../../src-tauri/crates/modler-mcp/fixtures/scene-inspection.json'
import sceneToolCatalog from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'
import { PRIMITIVE_KINDS } from '../editor/primitives'
import {
  EDIT_DSL_VERSION,
  MAX_BATCH_COMMANDS,
  MAX_BATCH_LABEL_LENGTH,
  MAX_RESIZE_FACTOR,
  MAX_STABLE_ID_LENGTH,
  MIN_RESIZE_FACTOR,
  validateEditBatch,
  type EditDslIssueCode,
} from './editDsl'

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

const catalog = sceneToolCatalog as unknown as ToolCatalog
const fixtures = editBatchFixtures as unknown as BatchFixtureFile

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
  it('publishes the released server and exactly both scene tools', () => {
    expect(catalog.serverName).toBe('lowpoly-modler')
    expect(catalog.tools.map((entry) => entry.name)).toEqual([
      'inspect_scene',
      'apply_edits',
    ])
  })

  it('keeps inspect_scene empty-parameter and read-only', () => {
    const inspect = tool('inspect_scene')
    expect(inspect.annotations.readOnlyHint).toBe(true)
    expect(inspect.inputSchema.type).toBe('object')
    expect(object(inspect.inputSchema.properties)).toEqual({})
    expect(inspect.inputSchema.additionalProperties).toBe(false)
  })

  it('mirrors the canonical envelope limits', () => {
    const schema = applyEditsSchema()
    const properties = object(schema.properties)
    expect(schema.additionalProperties).toBe(false)
    expect(object(properties.dslVersion).const).toBe(EDIT_DSL_VERSION)

    const revision = object(properties.baseRevision)
    expect(revision.type).toBe('integer')
    expect(revision.minimum).toBe(0)
    expect(revision.maximum).toBe(Number.MAX_SAFE_INTEGER)

    const label = object(properties.label)
    expect(label.type).toBe('string')
    expect(label.minLength).toBe(1)
    expect(label.maxLength).toBe(MAX_BATCH_LABEL_LENGTH)

    const commands = object(properties.commands)
    expect(commands.type).toBe('array')
    expect(commands.minItems).toBe(1)
    expect(commands.maxItems).toBe(MAX_BATCH_COMMANDS)
  })

  it('documents all four V1 commands with canonical kinds and limits', () => {
    expect(commandTypes()).toEqual([
      'addPart',
      'transformPart',
      'resizePart',
      'fillFace',
    ])

    const definitions = schemaDefinitions()
    const addPart = object(definitions.addPart)
    expect(addPart.required).toEqual(['type', 'primitive', 'position'])
    expect(object(object(addPart.properties).primitive).enum).toEqual([
      ...PRIMITIVE_KINDS,
    ])
    expect(object(object(addPart.properties).type).const).toBe('add-part')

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
    expect(fillFace.required).toEqual(['type', 'faceId', 'color'])
    expect(object(object(fillFace.properties).type).const).toBe('fill-face')

    const stableId = object(definitions.stableId)
    expect(stableId.maxLength).toBe(MAX_STABLE_ID_LENGTH)
    expect(stableId.pattern).toBe('^[A-Za-z0-9][A-Za-z0-9._-]*$')

    const color = object(definitions.color)
    expect(color.minItems).toBe(4)
    expect(color.maxItems).toBe(4)
    const channel = object(color.items)
    expect(channel.type).toBe('integer')
    expect(channel.minimum).toBe(0)
    expect(channel.maximum).toBe(255)

    for (const value of Object.values(definitions)) {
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
      'fill-face',
      'resize-part',
      'transform-part',
    ])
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
