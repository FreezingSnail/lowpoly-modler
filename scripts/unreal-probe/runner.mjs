#!/usr/bin/env node
/**
 * D7 (`lowpoly-modler-5pss.6.7`): disposable Unreal cinematic import probe.
 *
 * Usage:
 *   node scripts/unreal-probe/runner.mjs [--out <dir>] [--editor <UnrealEditor-Cmd>]
 *                                        [--import-path interchange-gltf|legacy-gltf-asset-import-task]
 *                                        [--keep]
 *
 * Exit codes:
 *   0 = real host detected AND clean import + reimport + comparison PASS
 *   1 = real host detected AND measured expectation FAIL
 *   2 = UNAVAILABLE (no Unreal host; exact detection + contract-only evidence)
 *   3 = real host detected BUT probe execution/version/report ERROR
 *
 * The runner NEVER claims Unreal playback success without a real editor report.
 * On UNAVAILABLE it writes exact detection commands and local sidecar→Sequencer
 * contract evaluation, explicitly marked `contract-only` / `hostVerified: false`.
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectUnrealHost, createSystemRunner, UNREAL_DETECTION_VERSION } from './detect.mjs'
import {
  UNREAL_PROBE_CONTRACT_VERSION,
  buildUnrealProbeSpec,
  compareWithReference,
  mapEventsToSequencer,
  sha256Hex,
} from './contract.mjs'
import { writeFixture, RETIME_SECONDS } from './fixture.mjs'

export const UNREAL_PROBE_RUNNER_VERSION = 'unreal-probe-runner@1'
export const UNREAL_PROBE_REPORT_MARKER = 'UNREAL_PROBE_REPORT_JSON:'
const HERE = dirname(fileURLToPath(import.meta.url))

/** Exclusions that make any host PASS claim untrustworthy. */
export const BLOCKING_EXCLUSION_SCOPES = new Set([
  'pose-sample',
  'aim-measurement',
  'framing-measurement',
  'camera-cut-binding-id',
  'camera-cuts',
  'camera-binding',
  'event-track',
  'duplicate-instances',
  'duplicate-instance',
])

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function hasMeasuredSample(sample) {
  return sample !== null && typeof sample === 'object'
    && sample.observedFromEditor === true
    && isFiniteNumber(sample.positionErrorCm)
    && isFiniteNumber(sample.aimErrorDegrees)
    && isFiniteNumber(sample.framingErrorPixels)
    && sample.positionCm !== null && typeof sample.positionCm === 'object'
}

function hasReadbackEvent(event) {
  return event !== null && typeof event === 'object'
    && typeof event.eventId === 'string' && event.eventId !== ''
    && isFiniteNumber(event.outputFrame)
    && isFiniteNumber(event.dispatchOrder)
    && event.readbackOk === true
    && typeof event.keyHandle === 'string' && event.keyHandle !== '' && event.keyHandle !== 'None'
}

function parseArgs(argv) {
  const opts = { outDir: null, editor: null, importPath: 'interchange-gltf', keep: false, retimeSeconds: RETIME_SECONDS }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') opts.outDir = argv[++i]
    else if (arg === '--editor') opts.editor = argv[++i]
    else if (arg === '--import-path') opts.importPath = argv[++i]
    else if (arg === '--keep') opts.keep = true
    else if (arg === '--retime-seconds') opts.retimeSeconds = Number(argv[++i])
  }
  return opts
}

function parseMarkedReport(stdout) {
  const markerIndex = String(stdout ?? '').lastIndexOf(UNREAL_PROBE_REPORT_MARKER)
  if (markerIndex < 0) return null
  const line = String(stdout).slice(markerIndex + UNREAL_PROBE_REPORT_MARKER.length).split(/\r?\n/u)[0].trim()
  try {
    const parsed = JSON.parse(line)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

function disposableProject(dir, engineVersion) {
  const uproject = {
    FileVersion: 3,
    EngineAssociation: typeof engineVersion === 'string' && engineVersion !== ''
      ? engineVersion.slice(0, 3) === '5.' ? `5.${engineVersion.split('.')[1] ?? '5'}` : '5.5'
      : '5.5',
    Category: 'UnrealProbe',
    Description: 'Disposable D7 cinematic import probe project (no artist assets)',
    Modules: [],
    Plugins: [
      { Name: 'PythonScriptPlugin', Enabled: true },
      { Name: 'Interchange', Enabled: true },
      { Name: 'InterchangeEditor', Enabled: true },
    ],
  }
  const path = join(dir, 'UnrealProbe.uproject')
  writeJson(path, uproject)
  return path
}

/**
 * Main orchestration with injectable seams for tests:
 * `detect`, `runner`, `writeFixture`, `readFile`.
 */
export function runUnrealProbe(options = {}) {
  const args = options.args ?? {}
  const outDir = resolve(options.outDir ?? args.outDir ?? join(HERE, '.tmp', 'unreal-probe'))
  const retimeSeconds = options.retimeSeconds ?? args.retimeSeconds ?? RETIME_SECONDS
  const keep = options.keep ?? args.keep ?? false
  const detect = options.detect ?? detectUnrealHost
  const run = options.runner ?? createSystemRunner()
  const fixtureWriter = options.writeFixture ?? writeFixture
  const readFile = options.readFile ?? ((p) => readFileSync(p, 'utf8'))

  mkdirSync(outDir, { recursive: true })
  const fixtureDir = join(outDir, 'fixture')
  const fixtureResult = fixtureWriter(fixtureDir)
  const original = JSON.parse(readFile(join(fixtureDir, 'cinematic-manifest.json')))
  const bake = JSON.parse(readFile(join(fixtureDir, 'cinematic', 'runtime-bake.json')))
  const shot = JSON.parse(readFile(join(fixtureDir, 'cinematic', 'shot-camera-light.json')))
  const prefabs = JSON.parse(readFile(join(fixtureDir, 'prefabs', 'prefab-families.json')))
  const nativeReference = JSON.parse(readFile(join(fixtureDir, 'native-reference.json')))
  const sidecars = { manifest: original, bake, shot, prefabs, reference: nativeReference }

  const env = { ...process.env }
  if (args.editor && !options.detect) env.UNREAL_EDITOR_CMD = args.editor
  const detection = detect({ env, runner: run })
  const spec = buildUnrealProbeSpec(sidecars, {
    fixtureId: 'unreal-cinematic-probe',
    fixtureDir,
    disposableProjectDir: join(outDir, 'disposable'),
    editorCmdPath: detection.editorCmdPath,
    importPathPin: detection.importPath?.preferred === 'interchange-gltf' ? 'interchange-gltf' : 'legacy-gltf-asset-import-task',
    retimeSeconds,
  })
  writeJson(join(outDir, 'probe-spec.json'), spec)

  const contractComparison = compareWithReference({
    observed: { source: 'contract-only', hostVerified: false, samples: [], events: [] },
    reference: nativeReference,
  })

  const baseEvidence = {
    runnerVersion: UNREAL_PROBE_RUNNER_VERSION,
    detectionVersion: UNREAL_DETECTION_VERSION,
    contractVersion: UNREAL_PROBE_CONTRACT_VERSION,
    fixtureVersion: fixtureResult.fixtureVersion,
    fixtureSha256: fixtureResult.glbSha256,
    fixtureFiles: fixtureResult.files,
    retimeSeconds,
    retimeFrames: spec.retimeFramesAtOutputRate,
    disposableDir: outDir,
    detection,
    contract: {
      source: 'contract-only',
      hostVerified: false,
      cuts: spec.cuts,
      events: spec.events,
      instances: spec.instances,
      ledger: spec.ledger,
      comparison: contractComparison,
    },
    hostVerified: false,
  }

  if (detection.status !== 'AVAILABLE') {
    const evidence = {
      ...baseEvidence,
      status: 'UNAVAILABLE',
      exitCode: 2,
      conclusion: 'Unreal host unavailable: import, reimport, Sequencer reconstruction, pose and timing are UNVERIFIED. Only sidecar→Sequencer contract checks ran.',
    }
    writeJson(join(outDir, 'unavailable-evidence.json'), evidence)
    return { ...evidence, exitCode: 2 }
  }

  const disposableDir = join(outDir, 'disposable')
  mkdirSync(disposableDir, { recursive: true })
  const uproject = disposableProject(disposableDir, detection.version?.engineVersion)
  const template = join(HERE, 'ue_probe_template.py')
  const reportPath = join(outDir, 'host-report.json')
  const envRun = {
    ...process.env,
    UNREAL_PROBE_SPEC: join(outDir, 'probe-spec.json'),
    UNREAL_PROBE_REPORT: reportPath,
    UNREAL_PROBE_KEEP: keep ? '1' : '0',
  }
  const argsRun = [
    uproject,
    `-ExecutePythonScript=${template}`,
    '-unattended',
    '-nop4',
    '-nosplash',
    '-NullRHI',
    '-stdout',
    '-FullStdOutLogOutput',
    `-AbsLog=${join(outDir, 'unreal-editor.log')}`,
  ]
  const executed = run(detection.editorCmdPath, argsRun, { cwd: disposableDir, env: envRun, timeout: options.timeout ?? 600000 })
  let hostReport = null
  if (existsSync(reportPath)) {
    try { hostReport = JSON.parse(readFile(reportPath)) } catch { hostReport = null }
  }
  if (hostReport === null) hostReport = parseMarkedReport(executed.stdout)
  if (hostReport === null) {
    const evidence = {
      ...baseEvidence,
      status: 'ERROR',
      exitCode: 3,
      invocation: { executable: detection.editorCmdPath, args: argsRun },
      process: { status: executed.status, timedOut: executed.timedOut === true, stdoutTail: String(executed.stdout ?? '').slice(-4000), stderrTail: String(executed.stderr ?? '').slice(-4000) },
      conclusion: 'Unreal host detected but no structured probe report was produced; playback UNVERIFIED.',
    }
    writeJson(join(outDir, 'error-evidence.json'), evidence)
    return { ...evidence, exitCode: 3 }
  }

  const exclusions = Array.isArray(hostReport.exclusions) ? hostReport.exclusions : []
  const blockingExclusions = exclusions.filter((e) => BLOCKING_EXCLUSION_SCOPES.has(e?.scope))
  const measurementGaps = []
  const observedVariants = {}
  for (const label of ['Original', 'Retimed']) {
    const variant = hostReport.variants?.[label]
    const ref = label === 'Original' ? nativeReference : JSON.parse(readFile(join(fixtureDir, 'retimed', 'native-reference.json')))
    const samples = variant?.comparison?.samples ?? []
    const events = variant?.comparison?.events ?? []
    for (const sample of ref.samples ?? []) {
      const obs = samples.find((s) => s.sampleId === sample.sampleId)
      if (!hasMeasuredSample(obs)) {
        measurementGaps.push({ variant: label, sampleId: sample.sampleId, reason: 'missing editor-measured pose/aim/framing' })
      }
    }
    for (const event of ref.events ?? []) {
      const obs = events.find((e) => e.eventId === event.eventId)
      if (!hasReadbackEvent(obs)) {
        measurementGaps.push({ variant: label, eventId: event.eventId, reason: 'missing readable Sequencer event key' })
      }
    }
    const observed = {
      source: hostReport.hostStatus === 'AVAILABLE' && hostReport.hostVerified === true ? 'host' : 'contract-only',
      hostVerified: hostReport.hostVerified === true,
      samples,
      events,
    }
    observedVariants[label] = compareWithReference({ observed, reference: ref })
  }
  const retimedEvents = mapEventsToSequencer({
    bake: { events: bake.events, cuts: bake.cuts, header: bake.header, sequence: bake.sequence },
  }, { retimeFrames: spec.retimeFramesAtOutputRate })
  const sourceUnchanged = hostReport.sourceMutation?.unchanged === true
    && sha256Hex(JSON.stringify(hostReport.sourceMutation?.before ?? {})) === sha256Hex(JSON.stringify(hostReport.sourceMutation?.after ?? {}))
  const validHost = hostReport.hostStatus === 'AVAILABLE'
    && typeof hostReport.versions?.engineVersion === 'string'
    && hostReport.versions.engineVersion !== ''
    && hostReport.variants?.Original !== undefined
    && hostReport.variants?.Retimed !== undefined
    && hostReport.importPath !== null
    && Array.isArray(hostReport.errors) && hostReport.errors.length === 0
    && sourceUnchanged
  const measurementComplete = validHost
    && hostReport.hostVerified === true
    && blockingExclusions.length === 0
    && measurementGaps.length === 0
    && Array.isArray(hostReport.variants?.Original?.sequence?.cutSections)
    && hostReport.variants.Original.sequence.cutSections.length > 0
    && hostReport.variants.Original.sequence.cutSections.every((s) => typeof s.observedBindingId === 'string' && s.observedBindingId !== '')
    && observedVariants.Original.pass
    && observedVariants.Retimed.pass
    && retimedEvents.ok
    && hostReport.variants.Original.instances?.sharedAssetOk === true
    && hostReport.variants.Original.instances?.distinctBindingsOk === true
  const passed = measurementComplete

  const evidence = {
    ...baseEvidence,
    hostVerified: measurementComplete,
    status: !validHost ? 'ERROR' : (passed ? 'PASS' : 'FAIL'),
    exitCode: !validHost ? 3 : (passed ? 0 : 1),
    invocation: { executable: detection.editorCmdPath, args: argsRun },
    process: { status: executed.status, timedOut: executed.timedOut === true },
    hostReport,
    measured: {
      editorVersion: hostReport.versions?.engineVersion ?? null,
      importerPath: hostReport.importPath?.path ?? null,
      importerVersion: hostReport.versions?.importerVersion ?? null,
      pluginVersions: hostReport.versions?.pluginVersions ?? {},
      sourceUnchanged,
      duplicateInstances: hostReport.variants?.Original?.instances ?? null,
      retimedEventCheck: retimedEvents,
      variants: observedVariants,
    },
    exclusions,
    blockingExclusions,
    measurementGaps,
    apiWarnings: hostReport.apiWarnings ?? [],
    conclusion: passed
      ? 'Real Unreal host verified: clean import, +4 s reimport, Sequencer reconstruction, editor-measured pose/aim/framing, duplicate instances and no source mutation passed.'
      : validHost
        ? 'Real Unreal host reported incomplete or failed measurements; host playback UNVERIFIED (see blockingExclusions and measurementGaps).'
        : 'Real Unreal host detected but probe report incomplete; playback UNVERIFIED.',
  }
  writeJson(join(outDir, 'probe-evidence.json'), evidence)
  return { ...evidence, exitCode: evidence.exitCode }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const result = runUnrealProbe({ args })
  const summary = {
    status: result.status,
    hostVerified: result.hostVerified,
    detection: result.detection.status,
    editorVersion: result.measured?.editorVersion ?? null,
    importerPath: result.measured?.importerPath ?? null,
    fixtureSha256: result.fixtureSha256,
    conclusion: result.conclusion,
    evidenceDir: result.disposableDir,
  }
  console.log(JSON.stringify(summary, null, 2))
  process.exit(result.exitCode)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
