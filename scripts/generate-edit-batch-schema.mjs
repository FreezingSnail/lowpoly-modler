#!/usr/bin/env node
/**
 * Generate (or drift-check) the MCP `apply_edits` schema from the shared
 * TypeScript declarations in `src/scripting/editBatchDeclarations.ts`.
 *
 * The declarations file is dependency-free TypeScript; this script transpiles
 * it with the repo's `typescript` devDependency and calls
 * `buildGeneratedApplyEditsSchema`, so runtime validation metadata and the
 * published schema share one source (lowpoly-modler-7iz.8: all 19 original
 * commands, plus the four lowpoly-modler-kbu.7 commands).
 *
 * Two deterministic artifacts are produced from that one output:
 *   1. the standalone artifact
 *      `src-tauri/crates/modler-mcp/schema/apply-edits.generated.json`
 *      (`--file <path>` overrides its destination), and
 *   2. the published tool catalog
 *      `src-tauri/crates/modler-mcp/schema/scene-tools.schema.json`, by
 *      splicing the generated schema into `apply_edits.inputSchema` and
 *      leaving every other byte of the catalog untouched
 *      (`--catalog <path>` overrides its destination).
 *
 * A third artifact, the opt-in compact catalog
 * `src-tauri/crates/modler-mcp/schema/compact-tools.schema.json`, is built
 * deterministically from the full catalog plus the compact inline sources in
 * `scripts/compact-mcp-catalog.mjs` (`--compact <path>` overrides its
 * destination). No compact schema depends on nested `$ref`/`oneOf`.
 *
 * Usage:
 *   node scripts/generate-edit-batch-schema.mjs [--file <path>] [--catalog <path>] [--compact <path>] [--examples <path>]
 *   node scripts/generate-edit-batch-schema.mjs --check [--file <path>] [--catalog <path>] [--compact <path>] [--examples <path>]
 *   node scripts/generate-edit-batch-schema.mjs --stdout
 *
 * Generation and check modes also validate the modeling-example
 * registry (default fixtures/modeling-examples.json) against the
 * generated DSL schema; a malformed example fails generation.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { buildCompactCatalog } from './compact-mcp-catalog.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const declarationsPath = join(repoRoot, 'src/scripting/editBatchDeclarations.ts')
const defaultArtifact = join(
  repoRoot,
  'src-tauri/crates/modler-mcp/schema/apply-edits.generated.json',
)
const defaultCatalog = join(
  repoRoot,
  'src-tauri/crates/modler-mcp/schema/scene-tools.schema.json',
)
const defaultCompactCatalog = join(
  repoRoot,
  'src-tauri/crates/modler-mcp/schema/compact-tools.schema.json',
)
const defaultExamples = join(
  repoRoot,
  'src-tauri/crates/modler-mcp/fixtures/modeling-examples.json',
)

const args = process.argv.slice(2)
const check = args.includes('--check')
const stdout = args.includes('--stdout')
function flagValue(name) {
  const index = args.indexOf(name)
  return index === -1 ? null : (args[index + 1] ?? null)
}
const fileArg = flagValue('--file')
const catalogArg = flagValue('--catalog')
const compactArg = flagValue('--compact')
const examplesArg = flagValue('--examples')
const target = fileArg ? resolve(fileArg) : defaultArtifact
const catalogTarget = catalogArg ? resolve(catalogArg) : defaultCatalog
const compactTarget = compactArg ? resolve(compactArg) : defaultCompactCatalog
const examplesTarget = examplesArg ? resolve(examplesArg) : defaultExamples

function loadBuilder() {
  const source = readFileSync(declarationsPath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: declarationsPath,
  })
  const moduleRecord = { exports: {} }
  const evaluate = new Function('module', 'exports', 'require', outputText)
  evaluate(moduleRecord, moduleRecord.exports, (id) => {
    throw new Error(`editBatchDeclarations must not import "${id}"`)
  })
  const build =
    moduleRecord.exports.buildGeneratedApplyEditsSchema ??
    moduleRecord.exports.buildGeneratedApplyEditsSlice
  if (typeof build !== 'function') {
    throw new Error(
      'editBatchDeclarations.ts must export buildGeneratedApplyEditsSchema',
    )
  }
  return build
}

/** Index just past the JSON string starting at `start` (a quote). */
function scanString(text, start) {
  let index = start + 1
  while (index < text.length) {
    const char = text[index]
    if (char === '\\') index += 2
    else if (char === '"') return index + 1
    else index += 1
  }
  throw new Error('unterminated string in catalog')
}

/** Index of the closing brace matching the `{` at `start`. */
function scanObjectEnd(text, start) {
  let depth = 0
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === '"') {
      index = scanString(text, index)
    } else if (char === '{') {
      depth += 1
      index += 1
    } else if (char === '}') {
      depth -= 1
      index += 1
      if (depth === 0) return index - 1
    } else {
      index += 1
    }
  }
  throw new Error('unterminated object in catalog')
}

/**
 * Replace the `apply_edits` tool's `inputSchema` object span in the raw
 * catalog text with the generated schema, preserving every other byte.
 */
function spliceCatalog(catalogText, generatedSchema) {
  const toolAnchor = catalogText.indexOf('"apply_edits"')
  if (toolAnchor === -1) throw new Error('catalog has no apply_edits tool')
  const keyAnchor = catalogText.indexOf('"inputSchema"', toolAnchor)
  if (keyAnchor === -1) throw new Error('apply_edits tool has no inputSchema')
  const valueStart = catalogText.indexOf('{', keyAnchor)
  const valueEnd = scanObjectEnd(catalogText, valueStart)
  const lineStart = catalogText.lastIndexOf('\n', keyAnchor) + 1
  const indentMatch = /^[ ]*/.exec(catalogText.slice(lineStart, keyAnchor))
  const indent = indentMatch ? indentMatch[0].length : 0
  const pad = ' '.repeat(indent)
  const body = JSON.stringify(generatedSchema, null, 2)
    .split('\n')
    .map((line, index) => (index === 0 ? line : pad + line))
    .join('\n')
  return catalogText.slice(0, valueStart) + body + catalogText.slice(valueEnd + 1)
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (typeof value === 'object' && value !== null) {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = canonical(value[key])
    return sorted
  }
  return value
}

function buildExpectedCatalog(catalogText, generatedSchema) {
  const spliced = spliceCatalog(catalogText, generatedSchema)
  const before = JSON.parse(catalogText)
  const after = JSON.parse(spliced)
  const beforeApply = before.tools.find((tool) => tool.name === 'apply_edits')
  const afterApply = after.tools.find((tool) => tool.name === 'apply_edits')
  if (!beforeApply || !afterApply) throw new Error('catalog has no apply_edits tool')
  if (
    JSON.stringify(canonical(afterApply.inputSchema)) !==
    JSON.stringify(canonical(generatedSchema))
  ) {
    throw new Error('spliced catalog apply_edits.inputSchema does not match the generated schema')
  }
  const expected = structuredClone(before)
  expected.tools.find((tool) => tool.name === 'apply_edits').inputSchema =
    generatedSchema
  if (JSON.stringify(canonical(after)) !== JSON.stringify(canonical(expected))) {
    throw new Error('splicing altered catalog content outside apply_edits.inputSchema')
  }
  return spliced
}

/**
 * Structural validation of modeling-example fixtures against the
 * generated DSL schema. Runs at generation/check time so a malformed
 * example fails generation instead of being served at runtime. Error
 * messages name schema fields/paths only, never fixture values.
 */
function validateValue(value, schema, defs, path, issues, depth) {
  if (issues.length >= 8 || depth > 40) return
  if (schema === null || typeof schema !== 'object') return
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.replace('#/$defs/', '')
    if (!defs[name]) {
      issues.push(`${path}: unknown schema definition`)
      return
    }
    validateValue(value, defs[name], defs, path, issues, depth + 1)
    return
  }
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const variants = schema.oneOf ?? schema.anyOf
    const passes = variants.some((variant) => {
      const probe = []
      validateValue(value, variant, defs, path, probe, depth + 1)
      return probe.length === 0
    })
    if (!passes) issues.push(`${path}: matches no accepted variant`)
    return
  }
  if (schema.not && typeof schema.not === 'object') {
    const probe = []
    validateValue(value, schema.not, defs, path, probe, depth + 1)
    if (probe.length === 0) issues.push(`${path}: matches forbidden shape`)
    return
  }
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    issues.push(`${path}: wrong constant`)
    return
  }
  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum.map((entry) => JSON.stringify(entry))
    if (!allowed.includes(JSON.stringify(value))) {
      issues.push(`${path}: value outside the accepted enum`)
      return
    }
  }
  const type = schema.type
  if (type === 'object' || (type === undefined && schema.properties)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      issues.push(`${path}: expected an object`)
      return
    }
    for (const field of schema.required ?? []) {
      if (!(field in value)) issues.push(`${path}: missing required field ${field}`)
    }
    const properties = schema.properties ?? {}
    for (const key of Object.keys(value)) {
      if (schema.additionalProperties === false && !(key in properties)) {
        issues.push(`${path}: unknown field`)
      } else if (properties[key]) {
        validateValue(value[key], properties[key], defs, `${path}.${key}`, issues, depth + 1)
      }
    }
    return
  }
  if (type === 'array') {
    if (!Array.isArray(value)) {
      issues.push(`${path}: expected an array`)
      return
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push(`${path}: below the minimum item count`)
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push(`${path}: above the maximum item count`)
    }
    if (schema.items) {
      value.forEach((item, index) =>
        validateValue(item, schema.items, defs, `${path}[${index}]`, issues, depth + 1),
      )
    }
    return
  }
  if (type === 'string') {
    if (typeof value !== 'string') issues.push(`${path}: expected a string`)
    else {
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        issues.push(`${path}: below the minimum length`)
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        issues.push(`${path}: above the maximum length`)
      }
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
        issues.push(`${path}: pattern mismatch`)
      }
    }
    return
  }
  if (type === 'integer' || type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push(`${path}: expected a finite number`)
      return
    }
    if (type === 'integer' && !Number.isSafeInteger(value)) {
      issues.push(`${path}: expected a safe integer`)
      return
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push(`${path}: below the minimum`)
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push(`${path}: above the maximum`)
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      issues.push(`${path}: not above the exclusive minimum`)
    }
    return
  }
  if (type === 'boolean' && typeof value !== 'boolean') {
    issues.push(`${path}: expected a boolean`)
  }
}

function validateModelingExamples(text, generatedSchema) {
  let registry
  try {
    registry = JSON.parse(text)
  } catch {
    throw new Error('modeling examples are not valid JSON')
  }
  const defs = generatedSchema.$defs ?? {}
  const issues = []
  const examples = registry?.examples
  if (!Array.isArray(examples) || examples.length === 0) {
    throw new Error('modeling examples must carry a non-empty examples array')
  }
  if (
    'usage' in registry &&
    (typeof registry.usage !== 'string' || registry.usage.trim() === '')
  ) {
    throw new Error('modeling examples usage must be a non-empty string')
  }
  const variantsByType = new Map()
  for (const definition of Object.values(defs)) {
    const candidates = []
    if (definition?.properties?.type?.const) candidates.push(definition)
    if (Array.isArray(definition?.oneOf)) {
      for (const variant of definition.oneOf) {
        if (variant?.properties?.type?.const) candidates.push(variant)
      }
    }
    for (const candidate of candidates) {
      const kind = candidate.properties.type.const
      if (!variantsByType.has(kind)) variantsByType.set(kind, [])
      variantsByType.get(kind).push(candidate)
    }
  }
  const seenNames = new Set()
  examples.forEach((example, index) => {
    const at = `examples[${index}]`
    if (typeof example?.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(example.name)) {
      issues.push(`${at}: invalid example name`)
      return
    }
    if (seenNames.has(example.name)) issues.push(`${at}: duplicate example name`)
    seenNames.add(example.name)
    for (const field of ['title', 'description']) {
      if (typeof example[field] !== 'string' || example[field].trim() === '') {
        issues.push(`${at}: missing ${field}`)
      }
    }
    if (!Array.isArray(example.commands) || example.commands.length === 0 || example.commands.length > 64) {
      issues.push(`${at}: commands must be an array of 1 to 64 commands`)
      return
    }
    example.commands.forEach((command, commandIndex) => {
      const atCommand = `${at}.commands[${commandIndex}]`
      const candidates = variantsByType.get(command?.type) ?? []
      if (candidates.length === 0) {
        issues.push(`${atCommand}: unknown command type`)
        return
      }
      const passes = candidates.some((candidate) => {
        const probe = []
        validateValue(command, candidate, defs, atCommand, probe, 0)
        return probe.length === 0
      })
      if (!passes) {
        const probe = []
        validateValue(command, candidates[0], defs, atCommand, probe, 0)
        issues.push(...probe)
      }
    })
  })
  if (issues.length > 0) {
    throw new Error(`modeling examples are invalid: ${issues.slice(0, 4).join('; ')}`)
  }
}

const generatedWrapper = loadBuilder()()
const generatedText = `${JSON.stringify(generatedWrapper, null, 2)}\n`
const generatedSchema = generatedWrapper.inputSchema
if (typeof generatedSchema !== 'object' || generatedSchema === null) {
  throw new Error('generated wrapper must carry an inputSchema object')
}
if (!stdout) {
  let examplesText
  try {
    examplesText = readFileSync(examplesTarget, 'utf8')
  } catch {
    throw new Error('modeling examples registry could not be read')
  }
  validateModelingExamples(examplesText, generatedSchema)
}
const catalogText = existsSync(catalogTarget)
  ? readFileSync(catalogTarget, 'utf8')
  : null
const expectedCatalogText =
  catalogText === null ? null : buildExpectedCatalog(catalogText, generatedSchema)
const expectedCompactText =
  expectedCatalogText === null
    ? null
    : `${JSON.stringify(buildCompactCatalog(JSON.parse(expectedCatalogText)), null, 2)}\n`

function display(path) {
  return relative(repoRoot, path) || path
}

if (check) {
  const stale = []
  if (!existsSync(target) || readFileSync(target, 'utf8') !== generatedText) {
    stale.push(`Generated MCP apply_edits schema is stale: ${display(target)}`)
  }
  if (expectedCatalogText === null || catalogText !== expectedCatalogText) {
    stale.push(
      `Published MCP catalog apply_edits schema is stale: ${display(catalogTarget)}`,
    )
  }
  if (
    expectedCompactText === null ||
    !existsSync(compactTarget) ||
    readFileSync(compactTarget, 'utf8') !== expectedCompactText
  ) {
    stale.push(
      `Published compact MCP catalog is stale: ${display(compactTarget)}`,
    )
  }
  if (stale.length > 0) {
    console.error(
      stale.join('\n') +
        '\nRun `npm run mcp:schema:generate` to refresh the checked-in artifacts.',
    )
    process.exit(1)
  }
  console.log(
    `Generated MCP apply_edits schema is current: ${display(target)}, ${display(catalogTarget)} and ${display(compactTarget)}`,
  )
} else if (stdout) {
  process.stdout.write(generatedText)
} else {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, generatedText)
  console.log(`Wrote generated MCP apply_edits schema: ${display(target)}`)
  if (expectedCatalogText !== null) {
    mkdirSync(dirname(catalogTarget), { recursive: true })
    writeFileSync(catalogTarget, expectedCatalogText)
    console.log(
      `Spliced generated apply_edits schema into published catalog: ${display(catalogTarget)}`,
    )
  }
  if (expectedCompactText !== null) {
    mkdirSync(dirname(compactTarget), { recursive: true })
    writeFileSync(compactTarget, expectedCompactText)
    console.log(
      `Wrote published compact MCP catalog: ${display(compactTarget)}`,
    )
  }
}
