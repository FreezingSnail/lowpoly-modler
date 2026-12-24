#!/usr/bin/env node
/**
 * CLI shell for the S5 skeletal-model Godot round-trip: argument
 * handling in plain node, TS pipeline bootstrapped under tsx (same
 * pattern as main.mjs).
 * Usage: node scripts/godot-roundtrip/skeletal-model-main.mjs [--godot <path>] [--out <report.json>] [--keep]
 * Exit: 0 pass; 1 expectation failed; 2 usage/engine unavailable; 3 import/probe failed.
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const tsxBin = join(here, '..', '..', 'node_modules', '.bin', 'tsx')
if (!existsSync(tsxBin)) {
  console.error('error: tsx binary not found under node_modules/.bin (run npm install first)')
  process.exit(2)
}
const result = spawnSync(tsxBin, [join(here, 'skeletal-model.ts'), ...process.argv.slice(2)], {
  stdio: 'inherit',
})
process.exit(result.status ?? 2)
