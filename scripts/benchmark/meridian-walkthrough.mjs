#!/usr/bin/env node
/**
 * B04 source-free Meridian walkthrough runner.
 *
 * Runs the walkthrough suite (src/scripting/meridianWalkthrough.test.ts),
 * which drives the B02 recipe + B03 battle report machinery on a
 * disposable blank project, compares the run against the B01
 * historical baseline, accounts for every required review view
 * (front, three-quarter, end, isolated craft, registered
 * quarter-cycle), verifies native reload from the snapshot bytes and
 * GLB motion from the exported animation channels, and writes the
 * report to scripts/benchmark/meridian-walkthrough-report.json.
 * Human reviewer verdicts stay separate and unrecorded.
 *
 *   node scripts/benchmark/meridian-walkthrough.mjs
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const result = spawnSync(
  'npx',
  ['vitest', 'run', 'src/scripting/meridianWalkthrough.test.ts'],
  { cwd: root, stdio: 'inherit' },
)
if (result.error) {
  console.error(`meridian-walkthrough: could not start vitest: ${result.error.message}`)
  process.exit(1)
}
if (result.status === 0) {
  console.log(
    'meridian-walkthrough-report: scripts/benchmark/meridian-walkthrough-report.json',
  )
}
process.exit(result.status ?? 1)
