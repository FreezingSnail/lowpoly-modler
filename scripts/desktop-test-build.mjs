#!/usr/bin/env node
/**
 * Build the test-only packaged binary used by the embedded WebDriver smoke.
 *
 * The normal production bundle has neither the Rust wdio plugins nor the
 * frontend bridge. This script enables both for the test binary only and adds
 * the missing wdio capability through TAURI_CONFIG.
 *
 * A13 defaults: the desktop frontend target skips the web Wasm toolchain and
 * the native `normal-bake-native` Cargo feature is on by default, so the
 * packaged test binary matches the production desktop executor. Set
 * LOWPOLY_NORMAL_BAKE_NATIVE=0 only for the packaged fallback demonstration
 * (builds without the native command so the tested TypeScript fallback
 * runs). Test-only comparison harnesses are enabled only with
 * VITE_NORMAL_BAKE_NATIVE=1 (set LOWPOLY_NORMAL_BAKE_TARGET=web for the
 * historical Wasm packaged check).
 */

import { spawnSync } from 'node:child_process'

const ROOT = new URL('..', import.meta.url).pathname
const NATIVE_DISABLED = process.env.LOWPOLY_NORMAL_BAKE_NATIVE === '0'
const NATIVE_COMPARE = process.env.VITE_NORMAL_BAKE_NATIVE === '1'
const TARGET = process.env.LOWPOLY_NORMAL_BAKE_TARGET ?? 'desktop'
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

const frontendEnv = {
  ...process.env,
  VITE_WDIO: '1',
  LOWPOLY_NORMAL_BAKE_TARGET: TARGET,
  ...(NATIVE_COMPARE ? { VITE_NORMAL_BAKE_NATIVE: '1' } : {}),
  ...(NATIVE_DISABLED ? { LOWPOLY_NORMAL_BAKE_NATIVE: '0' } : {}),
}

run('npm', ['run', 'build'], frontendEnv)

run('node', ['scripts/stage-mcp-sidecar.mjs', '--profile', 'release'], frontendEnv)

const cargoArgs = [
  'build',
  '--manifest-path',
  'src-tauri/Cargo.toml',
  '--release',
  ...(NATIVE_DISABLED ? ['--no-default-features'] : []),
  '--features',
  NATIVE_DISABLED
    ? 'wdio-webdriver,custom-protocol'
    : 'wdio-webdriver,custom-protocol,normal-bake-native',
  '--target-dir',
  'src-tauri/target/wdio',
]

run('cargo', cargoArgs, {
  ...frontendEnv,
  TAURI_CONFIG: JSON.stringify(TEST_CONFIG),
})
