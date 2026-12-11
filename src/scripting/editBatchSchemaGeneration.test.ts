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
  DRAW_FACE_SHAPE_DECLARATION,
  EDIT_BATCH_ENVELOPE_DECLARATION,
  MAX_RESIZE_FACTOR,
  MIN_RESIZE_FACTOR,
  RESIZE_PART_DECLARATION,
  SLICE_COMMAND_DECLARATIONS,
  TRANSFORM_PART_DECLARATION,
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
const tempDirs: string[] = []

function object(value: unknown, label = 'value'): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as JsonObject
}

function generatedSlice(): JsonObject {
  return object(buildGeneratedApplyEditsSlice().inputSchema, 'inputSchema')
}

function generatedDefs(): JsonObject {
  return object(generatedSlice().$defs, '$defs')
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

describe('generated MCP apply_edits schema slice', () => {
  it('matches the checked-in artifact byte for byte', () => {
    const expected = `${JSON.stringify(buildGeneratedApplyEditsSlice(), null, 2)}\n`
    expect(readFileSync(artifactPath, 'utf8')).toBe(expected)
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

  it('mirrors the advertised envelope and slice defs in the published catalog', () => {
    const slice = generatedSlice()
    const advertised = publishedApplySchema()
    const sliceProperties = object(slice.properties, 'properties')
    const advertisedProperties = object(advertised.properties, 'properties')

    expect(slice.required).toEqual(advertised.required)
    expect(slice.additionalProperties).toBe(false)
    for (const property of ['dslVersion', 'baseRevision', 'label']) {
      expect(sliceProperties[property], property).toEqual(
        advertisedProperties[property],
      )
    }
    const sliceCommands = object(sliceProperties.commands, 'commands')
    const advertisedCommands = object(
      advertisedProperties.commands,
      'advertised commands',
    )
    expect(sliceCommands.type).toBe(advertisedCommands.type)
    expect(sliceCommands.minItems).toBe(
      EDIT_BATCH_ENVELOPE_DECLARATION.minCommands,
    )
    expect(sliceCommands.maxItems).toBe(
      EDIT_BATCH_ENVELOPE_DECLARATION.maxCommands,
    )
    expect(sliceCommands.maxItems).toBe(advertisedCommands.maxItems)

    const advertisedRefs = (
      object(advertisedCommands.items, 'items').oneOf as JsonObject[]
    ).map((entry) => entry.$ref)
    const sliceRefs = (
      object(sliceCommands.items, 'items').oneOf as JsonObject[]
    ).map((entry) => entry.$ref)
    expect(sliceRefs).toEqual(
      SLICE_COMMAND_DECLARATIONS.map((decl) => `#/$defs/${decl.schemaName}`),
    )
    for (const ref of sliceRefs) {
      expect(advertisedRefs).toContain(ref)
    }

    const advertisedDefs = object(advertised.$defs, '$defs')
    for (const [name, fragment] of Object.entries(generatedDefs())) {
      expect(advertisedDefs[name], name).toEqual(fragment)
    }
  })

  it('is driven by the same declarations the runtime validator consumes', () => {
    expect(SLICE_COMMAND_DECLARATIONS.map((decl) => decl.type)).toEqual([
      'resize-part',
      'transform-part',
      'draw-face-shape',
    ])
    expect(SLICE_COMMAND_DECLARATIONS).toContain(RESIZE_PART_DECLARATION)
    expect(SLICE_COMMAND_DECLARATIONS).toContain(TRANSFORM_PART_DECLARATION)
    expect(SLICE_COMMAND_DECLARATIONS).toContain(DRAW_FACE_SHAPE_DECLARATION)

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

  it('describes a representative batch that the editor validator accepts', () => {
    const batch = {
      dslVersion: 1,
      baseRevision: 7,
      label: 'generated slice demo',
      commands: [
        { type: 'resize-part', partId: 'part-sign', axis: 'y', factor: 1.5 },
        {
          type: 'transform-part',
          partId: 'part-sign',
          position: { x: 1, y: 2, z: 3 },
        },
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
      ],
    }
    expect(validateEditBatch(batch)).toEqual([])

    // The generated catalog describes the same commands: every demo field is
    // declared, required fields match, and draw variants pin space/endpoints.
    const defs = generatedDefs()
    const commands = batch.commands as unknown as JsonObject[]
    const schemaNames = ['resizePart', 'transformPart']
    commands.slice(0, 2).forEach((command, index) => {
      const schema = object(defs[schemaNames[index]], schemaNames[index])
      const properties = object(schema.properties, 'properties')
      for (const field of Object.keys(command)) {
        expect(properties[field], `${schemaNames[index]}.${field}`).toBeDefined()
      }
      for (const required of schema.required as string[]) {
        expect(command[required]).toBeDefined()
      }
    })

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

  it('preserves issue codes, paths and ordering for invalid slice commands', () => {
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
})
