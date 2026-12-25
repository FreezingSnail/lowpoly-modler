#!/usr/bin/env node
/**
 * D6 (`lowpoly-modler-5pss.6.6`): reproducible Unity batch-mode fixture probe.
 *
 * Stages a disposable Unity project with the pinned importer manifest and
 * `template/ModlerCinematicProbe.cs`, runs a clean import and then a reimport
 * after a 4-second retime, and evaluates both against the pinned importer
 * contract (`contract.mjs`).
 *
 * With no installed/licensed Unity host the runner writes explicit
 * `status: "UNAVAILABLE"` evidence containing the exact detection commands,
 * pinned pair, invocation that would be used, and exit code 2. It NEVER
 * claims PASS without an actual editor run.
 *
 * Usage:
 *   node scripts/unity-probe/unity-probe-runner.mjs [--unity <editor>] [--fixture <dir>]
 *     [--out <report.json>] [--stage <dir>] [--keep] [--retime-seconds 4]
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildManifestJson,
  buildProjectVersionTxt,
  buildUnityInvocation,
  detectUnityHost,
  EXIT_CODES,
  readPackageManifestVersions,
  sampleLogErrors,
  UNITY_EXECUTE_METHOD,
  UNITY_PROBE_ADAPTER_VERSION,
  UNITY_PROBE_PROFILE,
  UNITY_PROBE_SCHEMA_VERSION,
} from './profile.mjs'
import { buildSyntheticFixturePack, retimeFixtureData } from './fixture.mjs'
import { evaluateCombinedProbe, expectedFromFixturePack } from './contract.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
/** Vitest rewrites import.meta.url to a root-relative path; fall back to cwd. */
const HERE = existsSync(join(MODULE_DIR, 'template')) ? MODULE_DIR : join(process.cwd(), 'scripts', 'unity-probe')
const TEMPLATE_DIR = join(HERE, 'template')
const MARKER = 'MODLER_UNITY_PROBE_JSON:'

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    unity: null, fixture: null, out: null, stage: null,
    keep: false, retimeSeconds: UNITY_PROBE_PROFILE.retimeSeconds, help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--keep') out.keep = true
    else if (arg === '--unity') out.unity = argv[++i]
    else if (arg === '--fixture') out.fixture = argv[++i]
    else if (arg === '--out') out.out = argv[++i]
    else if (arg === '--stage') out.stage = argv[++i]
    else if (arg === '--retime-seconds') out.retimeSeconds = Number(argv[++i])
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!Number.isFinite(out.retimeSeconds) || out.retimeSeconds <= 0) {
    throw new Error('--retime-seconds must be a positive number')
  }
  return out
}

export function readFixtureDirectory(dir) {
  const files = {}
  const walk = (current, prefix = '') => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full, relative)
      else if (entry.isFile()) files[relative] = readFileSync(full)
    }
  }
  walk(dir)
  return files
}

/** Parse the last C# probe JSON marker from Unity stdout/log text. */
export function parseProbeMarker(text) {
  const lines = String(text ?? '').split(/\r?\n/u)
  let found = null
  for (const line of lines) {
    const idx = line.indexOf(MARKER)
    if (idx !== -1) {
      const candidate = line.slice(idx + MARKER.length).trim()
      if (candidate.startsWith('{')) found = candidate
    }
  }
  if (found === null) return null
  try {
    const parsed = JSON.parse(found)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeText(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function writeFixtureFiles(stagePath, files) {
  const root = join(stagePath, 'Assets', 'ModlerProbe', 'fixture')
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return root
}

export function buildProbeConfig({
  variant, mode, fixtureDirectory, glbPath, durationFrames, fps,
  retimeFrames, expectedClean, expectedReimport,
}) {
  const expected = variant === 'clean' ? expectedClean : expectedReimport
  return {
    variant,
    mode,
    fixtureDirectory,
    glbPath,
    fps,
    durationFrames,
    retimeFrames,
    glbMeterRef: { x: 0, y: 1, z: 2 },
    expectedMeterRefUnity: expected.meterRefUnity,
    glbAsymmetricMarker: { x: 0.3, y: 1.2, z: 2.7 },
    expectedAsymmetricMarkerUnity: expected.asymmetricMarkerUnity,
    meterRefNodeName: 'Meter_Ref',
    asymmetricMarkerNodeName: 'joint-horn',
  }
}

/** Stage a disposable Unity project containing the pinned importer + fixture. */
export function stageProject({ stagePath, fixtureFiles, profile = UNITY_PROBE_PROFILE }) {
  mkdirSync(stagePath, { recursive: true })
  writeText(join(stagePath, 'ProjectSettings', 'ProjectVersion.txt'), buildProjectVersionTxt(profile))
  writeText(join(stagePath, 'Packages', 'manifest.json'), buildManifestJson(profile))
  writeText(join(stagePath, 'Assets', 'Editor', 'ModlerCinematicProbe.asmdef'), readFileSync(join(TEMPLATE_DIR, 'ModlerCinematicProbe.asmdef'), 'utf8'))
  writeText(join(stagePath, 'Assets', 'Editor', 'ModlerCinematicProbe.cs'), readFileSync(join(TEMPLATE_DIR, 'ModlerCinematicProbe.cs'), 'utf8'))
  const fixtureDirectory = writeFixtureFiles(stagePath, fixtureFiles)
  return { fixtureDirectory, glbPath: join(fixtureDirectory, 'models', 'model.glb') }
}

function runUnity(argv, { timeoutMs = 300000 } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolveRun({ exitCode: -1, stdout, stderr: stderr + '\n' + error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveRun({ exitCode: code ?? -1, stdout, stderr })
    })
  })
}

function invocationPreview(profile, stagePath, configPath, reportPath, logPath) {
  return buildUnityInvocation({
    executable: '<UNITY_EDITOR_EXECUTABLE>',
    projectPath: stagePath,
    configPath,
    reportPath,
    logPath,
  }).join(' ')
}

export async function runProbe(options = {}) {
  const args = options.args ?? parseArgs(options.argv ?? [])
  const profile = UNITY_PROBE_PROFILE
  const fps = profile.fps
  const deltaFrames = Math.round(args.retimeSeconds * fps)
  const stagePath = args.stage ? resolve(args.stage) : mkdtempSync(join(tmpdir(), 'modler-unity-probe-'))
  const createdTempStage = args.stage === undefined
  const cleanup = () => { if (createdTempStage && !args.keep) rmSync(stagePath, { recursive: true, force: true }) }

  const host = options.host ?? await detectUnityHost({
    unityOverride: args.unity,
    runCommand: options.runCommand,
    fs: options.fs,
  })

  const cleanPack = options.cleanPack ?? buildSyntheticFixturePack({ retimeFrames: 0, fps })
  const retimedPack = options.retimedPack ?? buildSyntheticFixturePack({ retimeFrames: deltaFrames, fps })
  const expectedClean = expectedFromFixturePack(cleanPack)
  const expectedReimport = expectedFromFixturePack(retimedPack)
  const fixtureFiles = args.fixture ? readFixtureDirectory(resolve(args.fixture)) : cleanPack.files
  const staged = stageProject({ stagePath, fixtureFiles, profile })
  const configCleanPath = join(stagePath, 'Assets', 'ModlerProbe', 'config-clean.json')
  const configReimportPath = join(stagePath, 'Assets', 'ModlerProbe', 'config-reimport.json')
  const cleanReportPath = join(stagePath, 'Assets', 'ModlerProbe', 'report-clean.json')
  const reimportReportPath = join(stagePath, 'Assets', 'ModlerProbe', 'report-reimport.json')
  const cleanLogPath = join(stagePath, 'Assets', 'ModlerProbe', 'unity-clean.log')
  const reimportLogPath = join(stagePath, 'Assets', 'ModlerProbe', 'unity-reimport.log')

  writeText(configCleanPath, `${JSON.stringify(buildProbeConfig({
    variant: 'clean', mode: 'clean', fixtureDirectory: staged.fixtureDirectory,
    glbPath: staged.glbPath, durationFrames: expectedClean.durationFrames, fps,
    retimeFrames: 0, expectedClean, expectedReimport,
  }), null, 2)}\n`)

  const base = {
    schemaVersion: UNITY_PROBE_SCHEMA_VERSION,
    adapterVersion: UNITY_PROBE_ADAPTER_VERSION,
    status: 'UNAVAILABLE',
    pinnedProfile: profile,
    stagedProject: args.keep ? stagePath : null,
    host,
    invocation: {
      clean: invocationPreview(profile, stagePath, configCleanPath, cleanReportPath, cleanLogPath),
      reimport: invocationPreview(profile, stagePath, configReimportPath, reimportReportPath, reimportLogPath),
      executeMethod: UNITY_EXECUTE_METHOD,
    },
    fixture: args.fixture ? { source: 'caller-directory' } : { source: 'synthetic' },
    clean: null,
    reimport: null,
    sampleErrors: [],
    unsupportedCapabilities: [],
    contractClaim: 'NONE (host did not run; pinned importer contract tests only)',
  }

  if (host.status !== 'AVAILABLE') {
    const report = {
      ...base,
      reason: 'unity-editor-unavailable-or-unlicensed',
      editorVersion: null,
      importerVersion: null,
      renderPipeline: null,
      ranImport: false,
      ranReimport: false,
    }
    if (args.out) writeText(resolve(args.out), `${JSON.stringify(report, null, 2)}\n`)
    cleanup()
    return { exitCode: EXIT_CODES.UNAVAILABLE, report }
  }

  const cleanArgv = buildUnityInvocation({
    executable: host.executable, projectPath: stagePath,
    configPath: configCleanPath, reportPath: cleanReportPath, logPath: cleanLogPath,
  })
  const cleanRun = options.runUnity
    ? await options.runUnity(cleanArgv, 'clean')
    : await runUnity(cleanArgv)
  const cleanLog = existsSync(cleanLogPath) ? readFileSync(cleanLogPath, 'utf8') : cleanRun.stdout + '\n' + cleanRun.stderr
  const cleanReport = existsSync(cleanReportPath)
    ? JSON.parse(readFileSync(cleanReportPath, 'utf8'))
    : parseProbeMarker(cleanLog)
  const cleanErrors = sampleLogErrors(cleanLog)

  if (cleanRun.exitCode !== 0 || cleanReport === null) {
    const report = {
      ...base,
      status: 'IMPORT_FAIL',
      reason: 'clean-import-failed',
      editorVersion: host.editorVersion,
      importerVersion: null,
      renderPipeline: null,
      ranImport: true,
      ranReimport: false,
      invocation: { ...base.invocation, clean: cleanArgv.join(' ') },
      clean: cleanReport,
      sampleErrors: [
        ...(cleanReport?.sampleErrors ?? []),
        ...cleanErrors,
        `unity-exit-code:${cleanRun.exitCode}`,
      ],
      unsupportedCapabilities: cleanReport?.unsupportedCapabilities ?? [],
    }
    if (args.out) writeText(resolve(args.out), `${JSON.stringify(report, null, 2)}\n`)
    cleanup()
    return { exitCode: EXIT_CODES.IMPORT_FAIL, report }
  }

  // Reimport after the exact 4-second retime: overwrite fixture sidecars in place
  // and run the same C# probe method with ForceUpdate asset reimport.
  const retimedFiles = args.fixture
    ? Object.fromEntries(Object.entries(fixtureFiles).map(([name, content]) => {
      if (!name.endsWith('.json')) return [name, content]
      try { return [name, `${JSON.stringify(retimeFixtureData(JSON.parse(content.toString('utf8')), deltaFrames, fps), null, 2)}\n`] }
      catch { return [name, content] }
    }))
    : retimedPack.files
  writeFixtureFiles(stagePath, retimedFiles)
  writeText(configReimportPath, `${JSON.stringify(buildProbeConfig({
    variant: 'reimport', mode: 'reimport', fixtureDirectory: staged.fixtureDirectory,
    glbPath: staged.glbPath, durationFrames: expectedReimport.durationFrames, fps,
    retimeFrames: deltaFrames, expectedClean, expectedReimport,
  }), null, 2)}\n`)

  const reimportArgv = buildUnityInvocation({
    executable: host.executable, projectPath: stagePath,
    configPath: configReimportPath, reportPath: reimportReportPath, logPath: reimportLogPath,
  })
  const reimportRun = options.runUnity
    ? await options.runUnity(reimportArgv, 'reimport')
    : await runUnity(reimportArgv)
  const reimportLog = existsSync(reimportLogPath) ? readFileSync(reimportLogPath, 'utf8') : reimportRun.stdout + '\n' + reimportRun.stderr
  const reimportReport = existsSync(reimportReportPath)
    ? JSON.parse(readFileSync(reimportReportPath, 'utf8'))
    : parseProbeMarker(reimportLog)
  const reimportErrors = sampleLogErrors(reimportLog)

  const combined = reimportReport === null
    ? { pass: false, failures: ['reimport produced no parseable probe report'], clean: null, reimport: null }
    : evaluateCombinedProbe({ cleanReport, reimportReport, expectedClean, expectedReimport, retimeSeconds: args.retimeSeconds, fps })

  const versions = cleanReport.versions ?? {}
  const report = {
    ...base,
    status: combined.pass && reimportRun.exitCode === 0 ? 'PASS' : 'FAIL',
    editorVersion: versions.editor ?? host.editorVersion,
    importerVersion: versions.importer ?? null,
    resolvedPackages: readPackageManifestVersions(stagePath).dependencies,
    renderPipeline: versions.renderPipeline ?? null,
    ranImport: true,
    ranReimport: true,
    invocation: { clean: cleanArgv.join(' '), reimport: reimportArgv.join(' ') },
    clean: cleanReport,
    reimport: reimportReport,
    evaluation: combined,
    sampleErrors: [
      ...(cleanReport?.sampleErrors ?? []),
      ...(reimportReport?.sampleErrors ?? []),
      ...cleanErrors,
      ...reimportErrors,
    ].slice(0, 24),
    unsupportedCapabilities: [...new Set([
      ...(cleanReport?.unsupportedCapabilities ?? []),
      ...(reimportReport?.unsupportedCapabilities ?? []),
    ])],
    contractClaim: combined.pass && reimportRun.exitCode === 0
      ? 'PASS (clean import + 4s reimport on recorded host)'
      : 'FAIL (recorded host comparison failures)',
  }
  if (args.out) writeText(resolve(args.out), `${JSON.stringify(report, null, 2)}\n`)
  cleanup()
  return { exitCode: combined.pass && reimportRun.exitCode === 0 ? EXIT_CODES.PASS : EXIT_CODES.COMPARE_FAIL, report }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const args = parseArgs()
    if (args.help) {
      process.stdout.write('D6 Unity cinematic probe\n  node scripts/unity-probe/unity-probe-runner.mjs [--unity <exe>] [--fixture <dir>] [--out <report.json>] [--stage <dir>] [--keep] [--retime-seconds 4]\n')
      process.exit(EXIT_CODES.PASS)
    }
    const { exitCode, report } = await runProbe({ args })
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    process.exit(exitCode)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(EXIT_CODES.USAGE)
  }
}
