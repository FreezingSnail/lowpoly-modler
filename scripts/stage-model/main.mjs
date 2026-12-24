#!/usr/bin/env node
/**
 * CLI shell for stage-model. Argument/help handling stays in plain node;
 * the TS pipeline (archive decode + GLB export) is bootstrapped under
 * the repo's tsx binary so `node main.mjs` works without a build step.
 * Logic lives in planner.mjs (pure, unit-tested) and pipeline.ts.
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, usageText } from './planner.mjs'

const args = process.argv.slice(2)
// Family mode has its own parser in the TS pipeline; the legacy
// model-only parse below must not reject --family before dispatch.
const isFamily = args.includes('--family') || args.includes('--mixed') || args.includes('--verify') || args.some((a) => a.startsWith('--mixed='))
const parsed = isFamily
  ? { ok: true, options: { input: null, out: null, help: false } }
  : parseArgs(args)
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
