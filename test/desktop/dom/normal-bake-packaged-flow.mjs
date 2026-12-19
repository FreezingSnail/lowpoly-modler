/**
 * Reproducible packaged Tauri Wasm offline load flow for
 * lowpoly-modler-a8h.11.
 *
 * Stage 1 builds the test-only packaged app with web Wasm assets (historical
 * A11 packaged check; desktop production now defaults to native Rust):
 *   LOWPOLY_NORMAL_BAKE_TARGET=web npm run desktop:test:build
 * Stage 2 runs the packaged WDIO spec that checks embedded Wasm asset loads
 * through the real Tauri asset protocol/CSP:
 *   npm run desktop:test:normal-bake-wasm:packaged
 *
 * Every stage is recorded in evidence/lowpoly-modler-a8h.11/packaged-load.json
 * with the exact command, exit status and output tail. A stage failure is a
 * reproducible blocker record, never a pass claim.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-a8h.11')
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const PACKAGED_BINARY = path.join(
  ROOT,
  'src-tauri',
  'target',
  'wdio',
  'release',
  'lowpoly-modler',
)
const OUTPUT_LIMIT = 12000

const scrub = (text) =>
  String(text)
    .split(ROOT)
    .join('<root>')
    .replace(/\/Users\/[^"'\s]+/g, '<host-path>')

function runStage(name, command, args, env) {
  const started = performance.now()
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const elapsedMs = performance.now() - started
  const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const sanitized = scrub(combined)
  const outputTail = sanitized.slice(-OUTPUT_LIMIT)
  const stage = {
    name,
    command: args.length === 0 ? command : `${command} ${args.join(' ')}`,
    exitStatus: result.status,
    signal: result.signal ?? null,
    elapsedMs: Math.round(elapsedMs),
    outputTail,
  }
  if (result.error !== undefined) {
    stage.startError = result.error.message
  }
  return stage
}

function main() {
  mkdirSync(EVIDENCE, { recursive: true })
  const env = {
    ...process.env,
    LOWPOLY_NORMAL_BAKE_TARGET: 'web',
  }
  const report = {
    schema: 'normal-bake-packaged-flow/v1',
    bead: 'lowpoly-modler-a8h.11',
    generatedAt: new Date().toISOString(),
    platform: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    packagedBinaryBefore: existsSync(PACKAGED_BINARY)
      ? {
          path: path.relative(ROOT, PACKAGED_BINARY),
          mtime: statSync(PACKAGED_BINARY).mtime.toISOString(),
          bytes: statSync(PACKAGED_BINARY).size,
        }
      : null,
    stages: [],
    status: 'pending',
  }

  const buildStage = runStage(
    'packagedBuild',
    'npm',
    ['run', 'desktop:test:build'],
    env,
  )
  report.stages.push(buildStage)
  if (buildStage.exitStatus !== 0) {
    report.status = 'blocked'
    report.blocker = {
      stage: 'packagedBuild',
      command: `LOWPOLY_NORMAL_BAKE_TARGET=web ${buildStage.command}`,
      exitStatus: buildStage.exitStatus,
      startError: buildStage.startError ?? null,
      reason:
        'Test-only packaged Tauri app could not be rebuilt with LOWPOLY_NORMAL_BAKE_TARGET=web; see outputTail for exact failure. Existing packaged binary predates this change unless rebuilt.',
    }
    writeFileSync(
      path.join(EVIDENCE, 'packaged-load.json'),
      `${JSON.stringify(report, null, 2)}\n`,
    )
    console.error(
      `packaged Wasm load check blocked at packagedBuild (exit ${buildStage.exitStatus}); see ${EVIDENCE_REL}/packaged-load.json`,
    )
    console.error(buildStage.outputTail.slice(-2000))
    process.exitCode = 1
    return
  }

  const specStage = runStage(
    'packagedSpec',
    'npm',
    ['run', 'desktop:test:normal-bake-wasm:packaged'],
    env,
  )
  report.stages.push(specStage)
  report.packagedBinaryAfter = existsSync(PACKAGED_BINARY)
    ? {
        path: path.relative(ROOT, PACKAGED_BINARY),
        mtime: statSync(PACKAGED_BINARY).mtime.toISOString(),
        bytes: statSync(PACKAGED_BINARY).size,
      }
    : null
  report.status = specStage.exitStatus === 0 ? 'pass' : 'fail'
  if (specStage.exitStatus !== 0) {
    report.blocker = {
      stage: 'packagedSpec',
      command: specStage.command,
      exitStatus: specStage.exitStatus,
      reason: 'Packaged WDIO Wasm load spec failed; see outputTail and packaged-wasm.json if written.',
    }
  }
  writeFileSync(
    path.join(EVIDENCE, 'packaged-load.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  )
  console.log(
    `packaged Wasm load flow ${report.status}; evidence ${EVIDENCE_REL}/packaged-load.json`,
  )
  if (report.status !== 'pass') process.exitCode = 1
}

main()
