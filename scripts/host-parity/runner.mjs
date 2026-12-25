#!/usr/bin/env node
/**
 * C-R12-3 (`lowpoly-modler-5pss.7.7`): named-host GPU/native capture parity
 * harness for the R12/I3 dressed sequence.
 *
 * Exit codes:
 *   0 = named host detected AND measured host frames satisfy all four pins
 *   1 = named host detected BUT captured evidence missing/failed (fail-closed)
 *   2 = UNAVAILABLE (no running Modler desktop/WebGL host; exact detection)
 *   3 = probe execution error
 *   4 = usage error
 *
 * With no host, the runner writes exact detection commands/reasons and NEVER
 * invokes a capture or fabricates pixels, draw calls, GPU strings or fps.
 *
 * Usage:
 *   node scripts/host-parity/runner.mjs [--out <dir>] [--capture <host-capture.json>]
 *                                       [--host <detected-host.json>]
 *                                       [--renderer-observation <file|json|->] [--help]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectModlerHost, parseRendererObservation, ROOT } from './detect.mjs'
import { evaluateHostParityCapture } from './contract.mjs'
import {
  EXIT_CODES,
  HEADLESS_PINS,
  HOST_PARITY_ADAPTER_VERSION,
  HOST_PARITY_BEAD,
  HOST_PARITY_CRITERION,
  HOST_PARITY_SCHEMA_VERSION,
  PERFORMANCE_CONTRACT,
  PIXEL_DIFF_THRESHOLDS,
  PROMOTION_CRITERIA,
  REQUIRED_HOST_INVOCATION,
  SEQUENCE_CONTRACT,
} from './profile.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

export function parseArgs(argv) {
  const out = { outDir: null, capture: null, host: null, rendererObservation: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--out') out.outDir = argv[++i]
    else if (arg === '--capture') out.capture = argv[++i]
    else if (arg === '--host') out.host = argv[++i]
    else if (arg === '--renderer-observation') out.rendererObservation = argv[++i]
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Resolve optional PNG file paths on a host capture into raw buffers. */
export function loadCaptureFile(path) {
  const capture = readJson(path)
  const base = dirname(resolve(path))
  for (const frame of Array.isArray(capture?.frames) ? capture.frames : []) {
    for (const variant of ['enabled', 'disabled']) {
      const side = frame?.[variant]
      if (!side || typeof side !== 'object') continue
      const pngPath = side.pngPath ?? (variant === 'enabled' ? side.enabledPng : side.disabledPng)
      if (typeof pngPath === 'string' && !side.png) {
        const full = resolve(base, pngPath)
        side.png = readFileSync(full)
        side.pngPath = pngPath
      }
    }
  }
  return capture
}

function writeEvidence(outDir, filename, report, writeFile) {
  if (!outDir) return null
  const path = join(outDir, filename)
  const text = JSON.stringify(report, null, 2) + '\n'
  if (writeFile) writeFile(path, text)
  else {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, 'utf8')
  }
  return path
}

/**
 * Orchestrate exact host detection and (only when a real host is available)
 * measured host-capture evaluation. All IO seams are injectable for tests.
 */
export function runHostParity(options = {}) {
  const args = options.args ?? parseArgs(options.argv ?? [])
  const outDir = options.outDir ?? args.outDir ?? null
  const writeFile = options.writeFile ?? null
  const detect = options.detect ?? (args.host
    ? () => readJson(args.host)
    : () => detectModlerHost({ rendererObservation: parseRendererObservation(args.rendererObservation) }))
  const capture = options.capture ?? (() => (args.capture ? loadCaptureFile(args.capture) : { source: 'missing' }))
  const evaluate = options.evaluate ?? evaluateHostParityCapture

  const base = {
    schemaVersion: HOST_PARITY_SCHEMA_VERSION,
    adapterVersion: HOST_PARITY_ADAPTER_VERSION,
    bead: HOST_PARITY_BEAD,
    criterion: HOST_PARITY_CRITERION,
    status: 'UNAVAILABLE',
    hostVerified: false,
    gpuClaim: null,
    reasons: [],
    detection: null,
    capture: null,
    evaluation: null,
    pinnedProfile: {
      sequence: SEQUENCE_CONTRACT,
      headlessPins: HEADLESS_PINS,
      pixelDiffThresholds: PIXEL_DIFF_THRESHOLDS,
      performance: PERFORMANCE_CONTRACT,
    },
    metrics: {
      pixelDiff: 'UNAVAILABLE',
      drawCalls: 'UNAVAILABLE',
      missedFramesAt720p: 'UNAVAILABLE',
      frameTimeP95Ms: 'UNAVAILABLE',
      warmupFrames: PERFORMANCE_CONTRACT.warmupFrames,
      sampleFrames: PERFORMANCE_CONTRACT.sampleFrames,
    },
    requiredHostInvocation: REQUIRED_HOST_INVOCATION,
    promotionCriteria: PROMOTION_CRITERIA,
    conclusion: 'No named host detected; GPU/native parity and I3/R12 cross-host claims remain UNAVAILABLE.',
  }

  let host
  try {
    host = options.host ?? detect()
  } catch (error) {
    const report = {
      ...base,
      status: 'ERROR',
      exitCode: EXIT_CODES.ERROR,
      error: error instanceof Error ? error.message : String(error),
      conclusion: 'Host detection errored; parity UNVERIFIED.',
    }
    writeEvidence(outDir, 'error-evidence.json', report, writeFile)
    return { exitCode: EXIT_CODES.ERROR, report }
  }

  const withHost = { ...base, detection: host }
  if (!host || host.status !== 'AVAILABLE' || host.hostVerified !== true) {
    const reasons = host?.reasons?.length
      ? host.reasons
      : ['host-verification-missing: no AVAILABLE + hostVerified named running host record']
    const report = {
      ...withHost,
      status: 'UNAVAILABLE',
      exitCode: EXIT_CODES.UNAVAILABLE,
      reasons,
      conclusion: 'Running Modler desktop/WebGL host unavailable; no pixel/draw-call/frame-time/GPU measurements taken. I3 and R12 cross-host quality and 16.7 ms claims remain UNAVAILABLE.',
    }
    writeEvidence(outDir, 'unavailable-evidence.json', report, writeFile)
    return { exitCode: EXIT_CODES.UNAVAILABLE, report }
  }

  let measured
  try {
    measured = capture()
  } catch (error) {
    const report = {
      ...withHost,
      status: 'ERROR',
      exitCode: EXIT_CODES.ERROR,
      error: `host-capture-load-error: ${error instanceof Error ? error.message : String(error)}`,
      conclusion: 'Named host detected but host capture could not be read; parity UNVERIFIED.',
    }
    writeEvidence(outDir, 'error-evidence.json', report, writeFile)
    return { exitCode: EXIT_CODES.ERROR, report }
  }

  const evaluation = evaluate(measured, host)
  const pass = evaluation.pass === true && measured?.source === SEQUENCE_CONTRACT.pixelSource
    && measured?.hostVerified === true
  const report = {
    ...withHost,
    status: pass ? 'PASS' : 'FAIL',
    exitCode: pass ? EXIT_CODES.PASS : EXIT_CODES.FAIL,
    hostVerified: pass,
    gpuClaim: pass ? (host.renderer?.unmaskedRenderer ?? host.renderer?.renderer ?? null) : null,
    capture: measured,
    evaluation,
    reasons: pass ? [] : [evaluation.reason ?? 'host-capture-contract-failed', ...(evaluation.failures ?? [])],
    metrics: pass ? {
      pixelDiff: Object.fromEntries(Object.entries(evaluation.frames).map(([frame, f]) => [frame, {
        beat: f.beat,
        meanAbsDiff: f.diff.meanAbsDiff,
        changedPixelFraction: f.diff.changedPixelFraction,
        enabledMeanLuma: f.diff.enabledMeanLuma,
      }])),
      drawCalls: Object.fromEntries(Object.entries(evaluation.frames).map(([frame, f]) => [frame, f.drawCalls])),
      missedFramesAt720p: Object.fromEntries(Object.entries(evaluation.frames).map(([frame, f]) => [frame, f.missedFrames])),
      frameTimeP95Ms: Object.fromEntries(Object.entries(evaluation.frames).map(([frame, f]) => [frame, f.frameMsP95])),
      warmupFrames: PERFORMANCE_CONTRACT.warmupFrames,
      sampleFrames: PERFORMANCE_CONTRACT.sampleFrames,
    } : base.metrics,
    conclusion: pass
      ? `PASS on named host ${host.renderer?.unmaskedRenderer ?? host.renderer?.renderer ?? 'unknown'}: measured 1280x720 enabled/disabled frames satisfy pins 239/240/360/816, draw calls <= 128 and 0 missed frames.`
      : 'Named host detected but measured host pixel evidence missing or failed; parity FAIL (no reference echo accepted).',
  }
  writeEvidence(outDir, 'probe-evidence.json', report, writeFile)
  return { exitCode: report.exitCode, report }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2))
    if (args.help) {
      process.stdout.write('Modler named-host parity runner\n  node scripts/host-parity/runner.mjs [--out <dir>] [--capture <host-capture.json>] [--host <detected-host.json>] [--renderer-observation <file|json|->]\n  exit 0 = PASS · 1 = FAIL (missing/failed pixel evidence) · 2 = UNAVAILABLE · 3 = ERROR\n')
      process.exit(EXIT_CODES.PASS)
    }
    const { exitCode, report } = runHostParity({ args })
    const summary = {
      status: report.status,
      bead: report.bead,
      criterion: report.criterion,
      hostVerified: report.hostVerified,
      detection: report.detection?.status ?? null,
      gpuClaim: report.gpuClaim,
      renderer: report.detection?.renderer?.unmaskedRenderer ?? null,
      reasons: report.reasons,
      failures: report.evaluation?.failures ?? [],
      evidenceDir: report.outDir ?? args.outDir ?? null,
      conclusion: report.conclusion,
    }
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
    process.exit(exitCode)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(EXIT_CODES.USAGE)
  }
}

export { ROOT }
