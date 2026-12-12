#!/usr/bin/env node
/**
 * B02 meridian recipe runner.
 *
 * Runs the end-to-end modeling recipe (src/scripting/meridianRecipe.test.ts)
 * through the real live editor API on a disposable blank project and
 * records B01 cost metrics to scripts/benchmark/meridian-recipe-report.json.
 * The recipe itself refuses dirty/non-blank projects (guard tested in the
 * suite); this runner never touches a personal project.
 *
 *   node scripts/benchmark/meridian-recipe.mjs
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const result = spawnSync(
  'npx',
  ['vitest', 'run', 'src/scripting/meridianRecipe.test.ts'],
  { cwd: root, stdio: 'inherit' },
)
if (result.error) {
  console.error(`meridian-recipe: could not start vitest: ${result.error.message}`)
  process.exit(1)
}
if (result.status === 0) {
  console.log(
    'meridian-recipe-report: scripts/benchmark/meridian-recipe-report.json',
  )
}
process.exit(result.status ?? 1)
