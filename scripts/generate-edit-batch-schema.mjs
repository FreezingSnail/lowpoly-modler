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
 * Usage:
 *   node scripts/generate-edit-batch-schema.mjs [--file <path>] [--catalog <path>]
 *   node scripts/generate-edit-batch-schema.mjs --check [--file <path>] [--catalog <path>]
 *   node scripts/generate-edit-batch-schema.mjs --stdout
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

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

const args = process.argv.slice(2)
const check = args.includes('--check')
const stdout = args.includes('--stdout')
function flagValue(name) {
  const index = args.indexOf(name)
  return index === -1 ? null : (args[index + 1] ?? null)
}
const fileArg = flagValue('--file')
const catalogArg = flagValue('--catalog')
const target = fileArg ? resolve(fileArg) : defaultArtifact
const catalogTarget = catalogArg ? resolve(catalogArg) : defaultCatalog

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

const generatedWrapper = loadBuilder()()
const generatedText = `${JSON.stringify(generatedWrapper, null, 2)}\n`
const generatedSchema = generatedWrapper.inputSchema
if (typeof generatedSchema !== 'object' || generatedSchema === null) {
  throw new Error('generated wrapper must carry an inputSchema object')
}
const catalogText = existsSync(catalogTarget)
  ? readFileSync(catalogTarget, 'utf8')
  : null
const expectedCatalogText =
  catalogText === null ? null : buildExpectedCatalog(catalogText, generatedSchema)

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
  if (stale.length > 0) {
    console.error(
      stale.join('\n') +
        '\nRun `npm run mcp:schema:generate` to refresh the checked-in artifacts.',
    )
    process.exit(1)
  }
  console.log(
    `Generated MCP apply_edits schema is current: ${display(target)} and ${display(catalogTarget)}`,
  )
} else if (stdout) {
  process.stdout.write(generatedText)
} else {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, generatedText)
  console.log(`Wrote generated MCP apply_edits schema: ${display(target)}`)
  if (catalogText !== null) {
    mkdirSync(dirname(catalogTarget), { recursive: true })
    writeFileSync(catalogTarget, expectedCatalogText)
    console.log(
      `Spliced generated apply_edits schema into published catalog: ${display(catalogTarget)}`,
    )
  }
}
