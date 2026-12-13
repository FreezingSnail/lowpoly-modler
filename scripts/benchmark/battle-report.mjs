#!/usr/bin/env node
/**
 * B03 battle review report runner.
 *
 * Runs the battle-report suite (src/scripting/battleReport.test.ts),
 * which drives the B02 meridian recipe on a disposable blank project,
 * collects measured evidence (camera images, V02 silhouettes, V01
 * screen layout, V03 contact-sheet cells, V04 frame-compare cells,
 * endpoint samples, native + GLB proof), flags missing/obscured/
 * clipped/animated formation discrepancies, and writes the report to
 * scripts/benchmark/battle-review-report.json. Reviewer scores stay
 * separate from measured evidence and start unrecorded.
 *
 *   node scripts/benchmark/battle-report.mjs
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const result = spawnSync(
  'npx',
  ['vitest', 'run', 'src/scripting/battleReport.test.ts'],
  { cwd: root, stdio: 'inherit' },
)
if (result.error) {
  console.error(`battle-report: could not start vitest: ${result.error.message}`)
  process.exit(1)
}
if (result.status === 0) {
  console.log(
    'battle-review-report: scripts/benchmark/battle-review-report.json',
  )
}
process.exit(result.status ?? 1)
