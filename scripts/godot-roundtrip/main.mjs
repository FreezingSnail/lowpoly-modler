#!/usr/bin/env node
/**
 * CLI shell for the Godot round-trip diagnostic. Argument/help handling
 * stays in plain node; the TS pipeline (editor import/export path) is
 * bootstrapped under the repo's tsx binary so `node main.mjs` works
 * without a build step. Logic lives in planner/compare/runner (.mjs,
 * unit-tested) and pipeline.ts (orchestration, injectable runner).
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, usageText } from './planner.mjs'

const args = process.argv.slice(2)
const parsed = parseArgs(args)
if (!parsed.ok) {
  console.error(`error: ${parsed.error}\n\n${usageText()}`)
  process.exit(2)
}
if (parsed.options.help) {
  console.log(usageText())
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const tsxBin = join(here, '..', '..', 'node_modules', '.bin', 'tsx')
if (!existsSync(tsxBin)) {
  console.error(
    'error: tsx binary not found under node_modules/.bin (run npm install first)',
  )
  process.exit(2)
}

const result = spawnSync(tsxBin, [join(here, 'pipeline.ts'), ...args], {
  stdio: 'inherit',
})
process.exit(result.status ?? 2)
