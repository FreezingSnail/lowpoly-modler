/**
 * Reproducible packaged production normal-bake flow (lowpoly-modler-a8h.13).
 *
 * Stage 1 builds the default packaged test app (desktop target, native bake
 * feature on by default, no Wasm assets or comparison entry) and runs the
 * ordinary Bake action harness expecting the native executor.
 * Stage 2 rebuilds with `LOWPOLY_NORMAL_BAKE_NATIVE=0` (native command not
 * compiled) and runs the same ordinary action expecting the tested TypeScript
 * fallback with the unavailable-backend reason. Every stage is recorded in
 * evidence/lowpoly-modler-a8h.13/packaged-production-flow.json.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-a8h.13')
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const PACKAGED_BINARY = path.join(ROOT, 'src-tauri', 'target', 'wdio', 'release', 'lowpoly-modler')
const OUTPUT_LIMIT = 10000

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
  return {
    name,
    command: `${command} ${args.join(' ')}`,
    exitStatus: result.status,
    signal: result.signal ?? null,
    elapsedMs: Math.round(performance.now() - started),
    outputTail: scrub(`${result.stdout ?? ''}${result.stderr ?? ''}`).slice(-OUTPUT_LIMIT),
    ...(result.error === undefined ? {} : { startError: result.error.message }),
  }
}

function binaryInfo() {
  if (!existsSync(PACKAGED_BINARY)) return null
  return {
    path: path.relative(ROOT, PACKAGED_BINARY),
    mtime: statSync(PACKAGED_BINARY).mtime.toISOString(),
    bytes: statSync(PACKAGED_BINARY).size,
  }
}

function distShape() {
  const dist = path.join(ROOT, 'dist')
  const rows = []
  const walk = (dir, prefix = '') => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel)
      else rows.push(rel)
    }
  }
  walk(dist)
  return {
    wasmAssets: rows.filter((row) => row.includes('normal-bake-wasm')),
    nativeCompareEntries: rows.filter((row) => row.includes('normal-bake-native-compare')),
    productionHarness: rows.filter((row) => row.includes('normal-bake-production')),
    workerAssets: rows.filter((row) => /normalBakeKernel\.worker-.*\.js$/u.test(row)),
  }
}

function readEvidence(file) {
  const full = path.join(EVIDENCE, file)
  return existsSync(full) ? JSON.parse(readFileSync(full, 'utf8')) : null
}

function main() {
  mkdirSync(EVIDENCE, { recursive: true })
  const baseEnv = { ...process.env }
  const report = {
    schema: 'normal-bake-production-packaged-flow/v1',
    bead: 'lowpoly-modler-a8h.13',
    generatedAt: new Date().toISOString(),
    platform: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    stages: [],
    status: 'pending',
  }

  const buildCommand = ['run', 'desktop:test:build']
  const specCommand = ['run', 'desktop:test:normal-bake-production:packaged']

  // Stage 1: default packaged desktop build -> native executor.
  const nativeBuild = runStage(
    'nativeBuildDefault',
    'npm',
    buildCommand,
    { ...baseEnv, LOWPOLY_NORMAL_BAKE_NATIVE: '1', LOWPOLY_NORMAL_BAKE_TARGET: 'desktop' },
  )
  nativeBuild.binaryAfter = binaryInfo()
  nativeBuild.distShape = distShape()
  report.stages.push(nativeBuild)
  if (nativeBuild.exitStatus !== 0) {
    report.status = 'blocked'
    report.blocker = { stage: 'nativeBuildDefault', reason: 'default packaged build failed; see outputTail' }
    writeFileSync(path.join(EVIDENCE, 'packaged-production-flow.json'), `${JSON.stringify(report, null, 2)}\n`)
    console.error(`packaged production flow blocked at nativeBuildDefault (exit ${nativeBuild.exitStatus})`)
    console.error(nativeBuild.outputTail.slice(-2000))
    process.exitCode = 1
    return
  }
  const nativeSpec = runStage('nativeSpec', 'npm', specCommand, {
    ...baseEnv,
    LOWPOLY_NORMAL_BAKE_PRODUCTION_E2E: '1',
    NORMAL_BAKE_EXPECT_EXECUTOR: 'native',
    NORMAL_BAKE_PRODUCTION_EVIDENCE: 'evidence/lowpoly-modler-a8h.13/packaged-production.json',
  })
  report.stages.push(nativeSpec)
  report.nativeOutcome = readEvidence('packaged-production.json')
  if (nativeSpec.exitStatus !== 0) {
    report.status = 'fail'
    report.blocker = { stage: 'nativeSpec', reason: 'native ordinary action spec failed; see outputTail and packaged-production.json' }
    writeFileSync(path.join(EVIDENCE, 'packaged-production-flow.json'), `${JSON.stringify(report, null, 2)}\n`)
    console.error(`packaged production flow failed at nativeSpec (exit ${nativeSpec.exitStatus})`)
    console.error(nativeSpec.outputTail.slice(-2000))
    process.exitCode = 1
    return
  }

  // Stage 2: build without the native command -> tested TypeScript fallback.
  const fallbackBuild = runStage(
    'fallbackBuildNoNative',
    'npm',
    buildCommand,
    {
      ...baseEnv,
      LOWPOLY_NORMAL_BAKE_NATIVE: '0',
      LOWPOLY_NORMAL_BAKE_TARGET: 'desktop',
    },
  )
  fallbackBuild.binaryAfter = binaryInfo()
  fallbackBuild.distShape = distShape()
  report.stages.push(fallbackBuild)
  if (fallbackBuild.exitStatus !== 0) {
    report.status = 'blocked'
    report.blocker = { stage: 'fallbackBuildNoNative', reason: 'fallback packaged build failed; see outputTail' }
    writeFileSync(path.join(EVIDENCE, 'packaged-production-flow.json'), `${JSON.stringify(report, null, 2)}\n`)
    console.error(`packaged production flow blocked at fallbackBuildNoNative (exit ${fallbackBuild.exitStatus})`)
    console.error(fallbackBuild.outputTail.slice(-2000))
    process.exitCode = 1
    return
  }
  const fallbackSpec = runStage('fallbackSpec', 'npm', specCommand, {
    ...baseEnv,
    LOWPOLY_NORMAL_BAKE_PRODUCTION_E2E: '1',
    NORMAL_BAKE_EXPECT_EXECUTOR: 'typescript',
    NORMAL_BAKE_PRODUCTION_EVIDENCE: 'evidence/lowpoly-modler-a8h.13/packaged-fallback.json',
  })
  report.stages.push(fallbackSpec)
  report.fallbackOutcome = readEvidence('packaged-fallback.json')
  report.status = fallbackSpec.exitStatus === 0 ? 'pass' : 'fail'
  if (fallbackSpec.exitStatus !== 0) {
    report.blocker = { stage: 'fallbackSpec', reason: 'fallback ordinary action spec failed; see outputTail and packaged-fallback.json' }
  }
  writeFileSync(path.join(EVIDENCE, 'packaged-production-flow.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log(`packaged production flow ${report.status}; evidence ${EVIDENCE_REL}/packaged-production-flow.json`)
  if (report.status !== 'pass') process.exitCode = 1
}

main()
