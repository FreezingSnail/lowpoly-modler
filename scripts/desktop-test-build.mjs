#!/usr/bin/env node
/**
 * Build the test-only packaged binary used by the embedded WebDriver smoke.
 *
 * The normal production bundle has neither the Rust wdio plugins nor the
 * frontend bridge. This script enables both for the test binary only and adds
 * the missing wdio capability through TAURI_CONFIG.
 */

import { spawnSync } from 'node:child_process'

const ROOT = new URL('..', import.meta.url).pathname
const NATIVE_BAKE = process.env.LOWPOLY_NORMAL_BAKE_NATIVE === '1'
const TEST_CONFIG = {
  app: {
    withGlobalTauri: true,
    security: {
      capabilities: [
        {
          identifier: 'wdio-test',
          windows: ['main'],
          permissions: ['core:default', 'wdio:default'],
        },
      ],
    },
  },
}

function run(command, args, env) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

run('npm', ['run', 'build'], {
  ...process.env,
  VITE_WDIO: '1',
  ...(NATIVE_BAKE ? { VITE_NORMAL_BAKE_NATIVE: '1' } : {}),
})

run('node', ['scripts/stage-mcp-sidecar.mjs', '--profile', 'release'], process.env)

run(
  'cargo',
  [
    'build',
    '--manifest-path',
    'src-tauri/Cargo.toml',
    '--release',
    '--features',
    NATIVE_BAKE
      ? 'wdio-webdriver,custom-protocol,normal-bake-native'
      : 'wdio-webdriver,custom-protocol',
    '--target-dir',
    'src-tauri/target/wdio',
  ],
  {
    ...process.env,
    VITE_WDIO: '1',
    ...(NATIVE_BAKE ? { VITE_NORMAL_BAKE_NATIVE: '1' } : {}),
    TAURI_CONFIG: JSON.stringify(TEST_CONFIG),
  },
)
