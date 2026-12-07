#!/usr/bin/env node
/**
 * Stage the Rust stdio MCP helper for Tauri's `externalBin` input.
 *
 * Tauri expects `binaries/modler-mcp-<target-triple>` at build time and then
 * copies the sidecar next to the app executable in Cargo's target directory
 * and in the final macOS bundle. Both release and development flows run this
 * script so a clean checkout builds the helper it needs.
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_TAURI = path.join(ROOT, 'src-tauri')
const BINARIES = path.join(SRC_TAURI, 'binaries')

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      throw new Error(`unexpected argument: ${arg}`)
    }
    const [flag, inline] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, undefined]
    const value = inline ?? argv[index + 1]
    if (!value || (inline === undefined && value.startsWith('--'))) {
      throw new Error(`${flag} requires a value`)
    }
    if (inline === undefined) index += 1
    options[flag.slice(2)] = value
  }
  return options
}

function hostTriple() {
  const result = spawnSync('rustc', ['-vV'], { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`rustc -vV failed with status ${result.status}`)
  }
  const line = result.stdout
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('host:'))
  if (!line) {
    throw new Error('rustc -vV did not report a host target triple')
  }
  return line.slice('host:'.length).trim()
}

function run(command, args, env) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with status ${result.status}`)
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const profile = options.profile ?? 'debug'
  if (profile !== 'debug' && profile !== 'release') {
    throw new Error(`--profile must be debug or release, got ${profile}`)
  }
  const target =
    options.target ?? process.env.TAURI_TARGET_TRIPLE ?? process.env.CARGO_BUILD_TARGET ?? hostTriple()
  if (target === 'universal-apple-darwin') {
    throw new Error('universal-apple-darwin staging is not implemented; stage each architecture')
  }

  const cargoArgs = [
    'build',
    '--manifest-path',
    'src-tauri/Cargo.toml',
    '--package',
    'modler-mcp',
    '--target',
    target,
  ]
  if (profile === 'release') cargoArgs.push('--release')

  run('cargo', cargoArgs, process.env)

  const built = path.join(SRC_TAURI, 'target', target, profile, 'modler-mcp')
  if (!existsSync(built) || !statSync(built).isFile()) {
    throw new Error(`expected built helper at ${built}`)
  }

  mkdirSync(BINARIES, { recursive: true })
  const staged = path.join(BINARIES, `modler-mcp-${target}`)
  copyFileSync(built, staged)
  chmodSync(staged, 0o755)
  if (statSync(staged).size === 0) {
    throw new Error(`staged helper is empty: ${staged}`)
  }
  process.stdout.write(`staged ${staged}\n`)
}

try {
  main()
} catch (error) {
  console.error(`stage-mcp-sidecar: ${error.message}`)
  process.exit(1)
}
