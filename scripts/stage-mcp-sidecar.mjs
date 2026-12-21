#!/usr/bin/env node
/**
 * Stage the Rust stdio MCP helper for Tauri's `externalBin` input.
 *
 * Tauri expects `binaries/modler-mcp-<target-triple>` at build time and then
 * copies the sidecar next to the app executable in Cargo's target directory
 * and in the final macOS bundle. Both release and development flows run this
 * script so a clean checkout builds the helper it needs.
 */

import { maintainStorage } from './storage-hook.mjs'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_TAURI = path.join(ROOT, 'src-tauri')
const BINARIES = path.join(SRC_TAURI, 'binaries')
const SCHEMA_DIR = path.join(SRC_TAURI, 'crates', 'modler-mcp', 'schema')
const BOOLEAN_FLAGS = new Set(['check'])

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      throw new Error(`unexpected argument: ${arg}`)
    }
    const [flag, inline] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, undefined]
    if (BOOLEAN_FLAGS.has(flag.slice(2))) {
      if (inline !== undefined) throw new Error(`${flag} does not take a value`)
      options[flag.slice(2)] = true
      continue
    }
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

// Cargo reports the executable even for custom target directories. Native
// builds share the desktop dependency tree. Cross builds keep their triple.
function buildHelpers(target, profile, check) {
  const args = [
    'build', '--manifest-path', 'src-tauri/Cargo.toml', '--package', 'modler-mcp',
    '--message-format=json-render-diagnostics', '--bin', 'modler-mcp-diagnose',
  ]
  if (!check) args.push('--bin', 'modler-mcp')
  if (target !== hostTriple() || process.env.CARGO_BUILD_TARGET) args.push('--target', target)
  if (profile === 'release') args.push('--release')
  const result = spawnSync('cargo', args, {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`cargo build failed with status ${result.status}`)
  const bins = new Map()
  for (const line of result.stdout.trim().split('\n')) {
    const message = JSON.parse(line)
    if (message.reason === 'compiler-artifact' && message.executable) {
      bins.set(message.target.name, message.executable)
    }
  }
  const diagnose = bins.get('modler-mcp-diagnose')
  const built = bins.get('modler-mcp')
  if (!diagnose || (!check && !built)) throw new Error('missing Cargo helper executable')
  return { diagnose, built }
}

function remedy(helper, profile) {
  return {
    restage: `npm run desktop:stage-mcp -- --profile ${profile}`,
    restart:
      'restart the desktop app, or run `opencode reload` (or `opencode service restart`) ' +
      'in OpenCode, then start a fresh session so the host re-reads tools/list; ' +
      'keep the same helper path',
  }
}

function describeMismatch(mismatch) {
  const field = mismatch.field ? `.${mismatch.field}` : ''
  return `  - ${mismatch.kind} ${mismatch.target}${field}: expected ${mismatch.expected}, advertised ${mismatch.actual}`
}

// Compare the helper the host launches with this checkout. The checkout
// schema directory is passed explicitly so an older diagnostic binary can
// never certify a stale helper against its own stale copy.
function verifyStagedHelper(stagedFile, { profile, diagnose }) {
  if (!existsSync(stagedFile)) {
    const steps = remedy(stagedFile, profile)
    throw new Error(
      `no staged helper at ${stagedFile}\nrestage: ${steps.restage}\nrestart: ${steps.restart}`,
    )
  }
  function verifyCatalog(catalogProfile) {
    const extra = catalogProfile === 'full'
      ? ['--catalog-profile', 'full', '--helper-arg', '--profile', '--helper-arg', 'full']
      : []
    const result = spawnSync(
      diagnose,
      [
        '--json',
        '--timeout-secs',
        '20',
        '--expected-schema-dir',
        SCHEMA_DIR,
        ...extra,
        '--helper',
        stagedFile,
      ],
      { cwd: ROOT, encoding: 'utf8' },
    )
    if (result.error) throw result.error
    const stdout = (result.stdout ?? '').trim()
    if (!stdout) {
      throw new Error(
        `diagnose produced no report (status ${result.status}): ${(result.stderr ?? '').trim()}`,
      )
    }
    const report = JSON.parse(stdout)
    if (result.status === 2 || report.ok === false) {
      throw new Error(
        `diagnose failed (${report.errorKind ?? 'unknown'}): ${report.error ?? stdout}`,
      )
    }
    if (result.status !== 0 || report.compatible === false) {
      const lines = [
        `staged helper does not match this checkout (${catalogProfile} catalog): ${stagedFile}`,
      ]
      for (const tool of report.missingTools ?? []) {
        lines.push(`  - missing tool: ${tool}`)
      }
      for (const mismatch of report.capabilityMismatches ?? []) {
        lines.push(describeMismatch(mismatch))
      }
      if (report.capabilityMismatchesTruncated) {
        lines.push('  - (capability mismatch list truncated)')
      }
      if (!(report.capabilityMismatches ?? []).length && !(report.missingTools ?? []).length) {
        lines.push(
          `  - apply_edits schema ${report.schemaStatus}: advertised ${report.advertisedSchemaFingerprint ?? '(none)'}, expected ${report.expectedSchemaFingerprint}`,
        )
      }
      const steps = report.remediation
        ? {
            restage: report.remediation.restageCommand,
            restart: report.remediation.restartInstruction,
          }
        : remedy(stagedFile, profile)
      lines.push(`restage: ${steps.restage}`)
      lines.push(`restart: ${steps.restart}`)
      throw new Error(lines.join('\n'))
    }
    const commands = report.advertisedCapabilities?.commandCount ?? 0
    process.stdout.write(
      `verified ${stagedFile} (${catalogProfile} catalog): ${commands} commands, ${report.advertisedTools?.length ?? 0} tools, apply_edits schema ${report.schemaStatus}\n`,
    )
  }

  verifyCatalog('full')
  verifyCatalog('compact')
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

  const staged = path.join(BINARIES, `modler-mcp-${target}`)
  if (!options.check) maintainStorage('auto')
  const { diagnose, built } = buildHelpers(target, profile, options.check)
  if (options.check) {
    verifyStagedHelper(staged, { profile, diagnose })
    return
  }

  mkdirSync(BINARIES, { recursive: true })
  copyFileSync(built, staged)
  chmodSync(staged, 0o755)
  if (statSync(staged).size === 0) {
    throw new Error(`staged helper is empty: ${staged}`)
  }
  process.stdout.write(`staged ${staged}\n`)
  verifyStagedHelper(staged, { profile, diagnose })
}

try {
  main()
} catch (error) {
  console.error(`stage-mcp-sidecar: ${error.message}`)
  process.exit(1)
}
