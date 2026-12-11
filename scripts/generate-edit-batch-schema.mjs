#!/usr/bin/env node
/**
 * Generate (or drift-check) the MCP `apply_edits` schema slice from the
 * shared TypeScript declarations in `src/scripting/editBatchDeclarations.ts`.
 *
 * The declarations file is dependency-free TypeScript; this script transpiles
 * it with the repo's `typescript` devDependency and calls
 * `buildGeneratedApplyEditsSlice`, so runtime validation metadata and the
 * published schema share one source. Output is deterministic JSON written to
 * `src-tauri/crates/modler-mcp/schema/apply-edits.generated.json`.
 *
 * Usage:
 *   node scripts/generate-edit-batch-schema.mjs [--file <path>] [--stdout]
 *   node scripts/generate-edit-batch-schema.mjs --check [--file <path>]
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

const args = process.argv.slice(2)
const check = args.includes('--check')
const stdout = args.includes('--stdout')
let fileArg = null
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--file') {
    fileArg = args[index + 1] ?? null
    index += 1
  }
}
const target = fileArg ? resolve(fileArg) : defaultArtifact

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
  const build = moduleRecord.exports.buildGeneratedApplyEditsSlice
  if (typeof build !== 'function') {
    throw new Error(
      'editBatchDeclarations.ts must export buildGeneratedApplyEditsSlice',
    )
  }
  return build
}

const generated = `${JSON.stringify(loadBuilder()(), null, 2)}\n`

if (check) {
  const display = relative(repoRoot, target) || target
  if (!existsSync(target) || readFileSync(target, 'utf8') !== generated) {
    console.error(
      `Generated MCP apply_edits schema slice is stale: ${display}\n` +
        'Run `npm run mcp:schema:generate` to refresh the checked-in artifact.',
    )
    process.exit(1)
  }
  console.log(`Generated MCP apply_edits schema slice is current: ${display}`)
} else if (stdout) {
  process.stdout.write(generated)
} else {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, generated)
  console.log(
    `Wrote generated MCP apply_edits schema slice: ${
      relative(repoRoot, target) || target
    }`,
  )
}
