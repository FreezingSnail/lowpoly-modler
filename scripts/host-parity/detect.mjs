#!/usr/bin/env node
/**
 * C-R12-3 (`lowpoly-modler-5pss.7.7`): exact named-host detection for a running
 * Lowpoly Modler desktop/WebGL host.
 *
 * Detection is never inferred from TypeScript/Node tests or from the mere
 * presence of a socket or compiled binary. Every probe command and its exact
 * outcome is recorded. MCP `app-unavailable`, missing scene IPC, or an
 * unobserved WebGL renderer string yields explicit UNAVAILABLE with no GPU or
 * version claim.
 *
 * Injectable `runner`, `mcpProbe`, `rendererProbe`, `rendererObservation` and
 * filesystem seams make the detection pure for contract tests while the
 * defaults execute real local commands. The live WebGL renderer string cannot
 * be read from Node, so the CLI accepts the exact result of evaluating
 * RENDERER_PROBE_EXPRESSION via `--renderer-observation <file|json|->`.
 *
 * Usage:
 *   node scripts/host-parity/detect.mjs [--json] [--out <report.json>]
 *                                       [--renderer-observation <file|json|->] [--help]
 * Exit codes: 0 = AVAILABLE, 2 = UNAVAILABLE, 4 = usage error.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform as osPlatform, release } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  EXIT_CODES,
  HOST_DETECTION_COMMANDS,
  HOST_PARITY_ADAPTER_VERSION,
  HOST_PARITY_BEAD,
  RENDERER_PROBE_EXPRESSION,
} from './profile.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(HERE, '..', '..')

export function createSystemRunner() {
  return (command, args = [], options = {}) => {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: 'utf8',
      timeout: options.timeout ?? 15000,
      maxBuffer: 8 * 1024 * 1024,
      input: options.input,
    })
    if (result.error !== undefined && result.error !== null) {
      return {
        status: null,
        stdout: String(result.stdout ?? ''),
        stderr: String(result.error.message ?? result.error),
        timedOut: result.error.code === 'ETIMEDOUT',
      }
    }
    return {
      status: result.status,
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? ''),
      timedOut: result.timedOut === true,
    }
  }
}

function firstNonEmptyLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return null
}

/**
 * Parse the CLI's live-host RENDERER_PROBE_EXPRESSION result: inline JSON,
 * a JSON file path, or `-` to read stdin. No default or guessed value exists.
 */
export function parseRendererObservation(spec, readFile = readFileSync) {
  if (spec === undefined || spec === null || spec === '') return null
  let text
  if (spec === '-') {
    text = readFileSync(0, 'utf8')
  } else if (String(spec).trimStart().startsWith('{')) {
    text = String(spec)
  } else {
    text = readFile(resolve(String(spec)), 'utf8')
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`--renderer-observation must be valid JSON (inline, file or -): ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--renderer-observation must be a JSON object with status:"MEASURED" and observedFromHost:true')
  }
  return parsed
}

/**
 * Real MCP stdio JSON-RPC probe: `initialize` + `notifications/initialized`
 * + `tools/call inspect_scene {query:{kind:"summary"}}` — read-only summary,
 * never a scene capture, render or export.
 */
export function probeMcpSummary({ executable, args = [], runner = createSystemRunner(), env = process.env, cwd = process.cwd() } = {}) {
  const command = [executable, ...args].join(' ')
  const recordedCommand = `${command} (stdio JSON-RPC initialize + tools/call inspect_scene {query:{kind:"summary"}})`
  if (!executable) {
    return {
      method: 'mcp-summary',
      command: 'modler-mcp --profile compact (stdio JSON-RPC initialize + tools/call inspect_scene {query:{kind:"summary"}})',
      status: 'UNAVAILABLE',
      code: 'mcp-helper-missing',
      message: 'No modler-mcp helper executable found.',
      serverInfo: null,
      buildIdentity: null,
      revision: null,
    }
  }
  const request = [
    {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'modler-host-parity-detect', version: HOST_PARITY_ADAPTER_VERSION },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'inspect_scene', arguments: { query: { kind: 'summary' } } },
    },
  ].map((v) => JSON.stringify(v)).join('\n') + '\n'

  const res = runner(executable, args, { env, cwd, input: request, timeout: 15000 })
  let init = null
  let call = null
  for (const line of String(res.stdout ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed.id === 1) init = parsed
      if (parsed.id === 2) call = parsed
    } catch {
      // Ignore non-JSON stdout lines (e.g. helper startup banner on stderr).
    }
  }
  const serverInfo = init?.result?.serverInfo ?? null
  const buildIdentity = init?.result?._meta?.['modler/buildIdentity'] ?? null
  const payload = call?.result?.structuredContent
    ?? (() => {
      const text = call?.result?.content?.find?.((c) => c?.type === 'text')?.text
      if (!text) return null
      try { return JSON.parse(text) } catch { return { message: text } }
    })()

  const outcome = {
    method: 'mcp-summary',
    command: recordedCommand,
    status: 'UNAVAILABLE',
    code: null,
    message: null,
    serverInfo,
    buildIdentity,
    revision: null,
    exitStatus: res.status ?? null,
    timedOut: res.timedOut === true,
    stderrLine: firstNonEmptyLine(res.stderr),
  }
  if (res.status !== 0 || !call) {
    outcome.code = res.timedOut ? 'mcp-timeout' : 'mcp-handshake-failed'
    outcome.message = 'MCP stdio handshake did not produce an inspect_scene result.'
    return outcome
  }
  if (call.error) {
    outcome.code = call.error.code ?? 'mcp-error'
    outcome.message = call.error.message ?? 'MCP tool error'
    return outcome
  }
  if (call.result?.isError === true || typeof payload?.code === 'string') {
    outcome.code = payload?.code ?? 'mcp-tool-error'
    outcome.message = payload?.message ?? 'inspect_scene returned an error'
    return outcome
  }
  outcome.status = 'AVAILABLE'
  outcome.code = 'ok'
  outcome.message = 'inspect_scene summary returned live scene state'
  outcome.revision = payload?.revision ?? payload?.scene?.revision ?? null
  return outcome
}

function defaultBinaryCandidates(platform) {
  const exe = platform === 'win32' ? 'lowpoly-modler.exe' : 'lowpoly-modler'
  return [
    join('src-tauri', 'target', 'debug', exe),
    join('src-tauri', 'target', 'release', exe),
    '/Applications/Lowpoly Modler.app/Contents/MacOS/Lowpoly Modler',
  ]
}

function defaultHelperCandidates(platform) {
  const exe = platform === 'win32' ? 'modler-mcp.exe' : 'modler-mcp'
  return [
    join('src-tauri', 'target', 'debug', exe),
    join('src-tauri', 'target', 'release', exe),
  ]
}

function defaultDiagnoseCandidates(platform) {
  const exe = platform === 'win32' ? 'modler-mcp-diagnose.exe' : 'modler-mcp-diagnose'
  return [
    join('src-tauri', 'target', 'debug', exe),
    join('src-tauri', 'target', 'release', exe),
  ]
}

function readCheckoutVersion(root, readFile) {
  try {
    const text = readFile(join(root, 'src-tauri', 'Cargo.toml'), 'utf8')
    const match = String(text).match(/^\s*version\s*=\s*"([^"]+)"/mu)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

function readBundleVersion(path, exists, readFile) {
  if (!exists(path)) return null
  try {
    const text = String(readFile(path, 'utf8'))
    const match = text.match(/CFBundleShortVersionString[\s\S]*?<string>\s*([^<\s]+)\s*<\/string>/u)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

function isAppProcess(line) {
  return /(?:Lowpoly Modler\.app\/Contents\/MacOS\/Lowpoly Modler|target\/(?:debug|release)\/lowpoly-modler(?:\s|$)|\/lowpoly-modler(?:\s|$))/u.test(line)
    && !/modler-mcp/u.test(line)
}

/**
 * Exact host detection. Returns a plain JSON-safe evidence record with every
 * probe command and its observed result.
 */
export function detectModlerHost(options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const runner = options.runner ?? createSystemRunner()
  const mcpProbe = options.mcpProbe ?? probeMcpSummary
  const exists = options.exists ?? existsSync
  const lstat = options.lstat ?? lstatSync
  const readFile = options.readFile ?? readFileSync
  const platform = options.platform ?? osPlatform()
  const archName = options.arch ?? arch()
  const osRelease = options.osRelease ?? release()
  const cpuModel = options.cpuModel ?? cpus()[0]?.model ?? null
  const root = options.root ?? ROOT
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0)
  const socketPath = env.MODLER_SCENE_SOCKET
    || `/tmp/lowpoly-modler-${uid}/scene-v1.sock`
  const binaryCandidates = options.binaryCandidates ?? defaultBinaryCandidates(platform)
  const helperCandidates = options.helperCandidates ?? defaultHelperCandidates(platform)
  const diagnoseCandidates = options.diagnoseCandidates ?? defaultDiagnoseCandidates(platform)
  const rendererProbe = options.rendererProbe ?? null

  const checks = []
  const record = (entry) => { checks.push({ ...entry }); return entry }
  const resolveExisting = (list) => list.find((p) => exists(p.startsWith('/') ? p : join(root, p))) ?? null
  const absolute = (p) => (p && !p.startsWith('/') ? join(root, p) : p)

  // 1. MCP inspect_scene summary (read-only; source of app-unavailable).
  const helper = options.mcpExecutable ?? resolveExisting(helperCandidates)
  const mcp = mcpProbe({
    executable: helper ? absolute(helper) : null,
    args: ['--profile', 'compact'],
    runner,
    env,
    cwd,
  })
  record({
    method: 'mcp-summary',
    command: mcp.command,
    result: mcp.status === 'AVAILABLE' ? 'ok' : 'unavailable',
    code: mcp.code,
    message: mcp.message,
    serverInfo: mcp.serverInfo,
    buildIdentity: mcp.buildIdentity,
  })

  // 2. Scene IPC status via diagnose --scene-status.
  let sceneStatus = { state: 'unavailable', nextAction: null, command: null, status: null }
  const diagnose = options.diagnoseExecutable ?? resolveExisting(diagnoseCandidates)
  if (diagnose) {
    const bin = absolute(diagnose)
    const command = `${bin} --scene-status`
    const res = runner(bin, ['--scene-status'], { env, cwd, timeout: 15000 })
    let parsed = null
    try { parsed = JSON.parse(String(res.stdout ?? '').trim()) } catch { parsed = null }
    sceneStatus = {
      state: parsed?.state ?? 'unavailable',
      nextAction: parsed?.nextAction ?? null,
      command,
      status: res.status ?? null,
      stdout: String(res.stdout ?? '').trim(),
      stderr: String(res.stderr ?? '').trim(),
    }
    record({ method: 'scene-status', command, result: sceneStatus.state, status: sceneStatus.status, stdout: sceneStatus.stdout })
  } else {
    for (const candidate of diagnoseCandidates) {
      record({ method: 'scene-status', command: `${absolute(candidate)} --scene-status`, result: 'missing' })
    }
  }

  // 3. App process list (exact ps command; helper processes excluded).
  const ps = runner('ps', ['-Ao', 'pid,comm,args'], { env, cwd, timeout: 10000 })
  const appProcesses = String(ps.stdout ?? '').split(/\r?\n/u).filter(isAppProcess)
  record({
    method: 'app-process',
    command: 'ps -Ao pid,comm,args',
    result: appProcesses.length > 0 ? 'found' : 'missing',
    matches: appProcesses.slice(0, 8),
    status: ps.status ?? null,
  })

  // 4. Scene socket presence (presence alone never proves live app).
  let socketPresent = false
  let socketKind = 'missing'
  try {
    const st = lstat(socketPath)
    socketPresent = st.isSocket()
    socketKind = st.isSocket() ? 'socket' : 'non-socket-file'
  } catch {
    socketPresent = false
  }
  record({ method: 'scene-socket', command: `test -S ${socketPath}`, result: socketPresent ? 'present' : 'missing', note: 'socket presence does not prove a live app' })

  // 5. Binary version: observed MCP helper serverInfo.version from the live
  //    stdio handshake, plus bundled Info.plist metadata when present. Running
  //    the GUI executable with `--version` is opt-in because Tauri binaries
  //    without a version flag would launch a window instead of answering.
  const binaryPath = options.appExecutable ?? resolveExisting(binaryCandidates)
  let observedVersion = mcp.status === 'AVAILABLE' ? (mcp.serverInfo?.version ?? null) : null
  let versionProbe = null
  if (options.runVersionProbe === true && binaryPath) {
    const bin = absolute(binaryPath)
    const command = `${bin} --version`
    const res = runner(bin, ['--version'], { env, cwd, timeout: 10000 })
    versionProbe = { command, status: res.status ?? null, stdout: String(res.stdout ?? '').trim(), stderr: String(res.stderr ?? '').trim() }
    const line = firstNonEmptyLine(versionProbe.stdout)
    if (res.status === 0 && line !== null) observedVersion = line
    record({ method: 'binary-version', command, result: observedVersion !== null ? 'ok' : 'failed', status: versionProbe.status, stdout: versionProbe.stdout, stderr: versionProbe.stderr })
  } else {
    const command = binaryPath ? `${absolute(binaryPath)} --version` : `${absolute(binaryCandidates[0])} --version`
    record({
      method: 'binary-version',
      command,
      result: 'skipped-gui-binary',
      observedMcpVersion: mcp.serverInfo?.version ?? null,
      note: 'GUI --version probe is opt-in (runVersionProbe); version above comes from live MCP serverInfo or app bundle metadata, not a checkout guess',
    })
  }
  const checkoutManifestVersion = readCheckoutVersion(root, readFile)
  const bundleVersion = readBundleVersion('/Applications/Lowpoly Modler.app/Contents/Info.plist', exists, readFile)

  // 6. OS release (exact platform command, recorded for host identity).
  const osCommand = platform === 'darwin' ? 'sw_vers -productVersion' : 'uname -sr'
  const osRes = runner(platform === 'darwin' ? 'sw_vers' : 'uname', platform === 'darwin' ? ['-productVersion'] : ['-sr'], { env, cwd, timeout: 5000 })
  record({ method: 'os-release', command: osCommand, result: osRes.status === 0 ? 'ok' : 'failed', stdout: String(osRes.stdout ?? '').trim() })

  // 7. Live WebGL renderer/GPU string (strictly from the live host context).
  let rendererObservation = null
  let rendererSource = null
  if (options.rendererObservation !== undefined) {
    rendererObservation = options.rendererObservation
    rendererSource = 'cli-renderer-observation'
  } else if (typeof rendererProbe === 'function') {
    try {
      rendererObservation = rendererProbe({ env, cwd })
      rendererSource = 'injectable-renderer-probe'
    } catch (error) {
      rendererObservation = { status: 'ERROR', message: error instanceof Error ? error.message : String(error) }
    }
  }
  const hostIdentityConfirmed = mcp.status === 'AVAILABLE' && sceneStatus.state === 'available'
  const rendererMeasured = hostIdentityConfirmed
    && rendererObservation?.status === 'MEASURED'
    && rendererObservation?.observedFromHost === true
    && typeof (rendererObservation.unmaskedRenderer ?? rendererObservation.renderer) === 'string'
    && (rendererObservation.unmaskedRenderer ?? rendererObservation.renderer).trim() !== ''
  const renderer = {
    status: rendererMeasured ? 'MEASURED' : 'UNAVAILABLE',
    source: rendererMeasured ? rendererSource : null,
    context: rendererMeasured ? (rendererObservation.context ?? null) : null,
    vendor: rendererMeasured ? (rendererObservation.vendor ?? null) : null,
    renderer: rendererMeasured ? (rendererObservation.renderer ?? null) : null,
    unmaskedVendor: rendererMeasured ? (rendererObservation.unmaskedVendor ?? null) : null,
    unmaskedRenderer: rendererMeasured ? (rendererObservation.unmaskedRenderer ?? null) : null,
    requiredProbeExpression: RENDERER_PROBE_EXPRESSION,
    error: rendererMeasured ? null : (rendererObservation?.message ?? null),
    ignoredObservationReason: !hostIdentityConfirmed && rendererObservation !== null
      ? 'host MCP/scene IPC unavailable; observed renderer string withheld from any host GPU claim'
      : null,
  }
  record({
    method: 'renderer-gpu-string',
    command: RENDERER_PROBE_EXPRESSION,
    result: renderer.status,
    unmaskedRenderer: renderer.unmaskedRenderer,
  })

  const reasons = []
  if (mcp.status !== 'AVAILABLE') {
    reasons.push(`mcp-app-unavailable: ${mcp.code ?? 'unknown'} — ${mcp.message ?? 'no MCP scene state'}`)
  }
  if (sceneStatus.state !== 'available') {
    reasons.push(`scene-ipc-unavailable: --scene-status state="${sceneStatus.state}"${sceneStatus.nextAction ? ` (${sceneStatus.nextAction})` : ''}`)
  }
  if (observedVersion === null) {
    reasons.push('binary-version-unverified: no running app binary or live MCP helper reported a host version')
  }
  if (!rendererMeasured) {
    reasons.push('renderer-gpu-string-unobserved: no live WebGL context reported RENDERER/UNMASKED_RENDERER_WEBGL')
  }

  const available = reasons.length === 0
  return {
    detectionVersion: HOST_PARITY_ADAPTER_VERSION,
    bead: HOST_PARITY_BEAD,
    status: available ? 'AVAILABLE' : 'UNAVAILABLE',
    hostVerified: available,
    gpuClaim: available ? renderer.unmaskedRenderer : null,
    reasons,
    node: { version: process.version, platform, arch: archName },
    os: { release: osRelease, platform, productVersion: firstNonEmptyLine(osRes.stdout) ?? null, cpuModel },
    mcp,
    sceneStatus,
    socket: { path: socketPath, present: socketPresent, kind: socketKind, note: 'socket file presence does not prove a live app' },
    processes: { appProcesses, command: 'ps -Ao pid,comm,args' },
    binary: {
      checkoutManifestVersion,
      checkoutManifestNote: 'read from src-tauri/Cargo.toml; NOT a running host version claim',
      bundleVersion,
      bundleVersionNote: 'read from /Applications/Lowpoly Modler.app/Contents/Info.plist if installed; NOT a running host version claim',
      observedVersion,
      observedMcpVersion: mcp.serverInfo?.version ?? null,
      buildIdentity: mcp.buildIdentity,
      versionProbe,
      candidates: binaryCandidates.map(absolute),
    },
    renderer,
    checks,
    detectionCommands: [...HOST_DETECTION_COMMANDS],
  }
}

export function parseArgs(argv) {
  const out = { json: true, out: null, rendererObservation: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--json') out.json = true
    else if (arg === '--out') out.out = argv[++i]
    else if (arg === '--renderer-observation') out.rendererObservation = argv[++i]
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

const USAGE = 'Modler named-host parity detection\n  node scripts/host-parity/detect.mjs [--json] [--out <report.json>] [--renderer-observation <file|json|->]\n  --renderer-observation accepts the JSON result of RENDERER_PROBE_EXPRESSION evaluated in the live WebGL host\n  exit 0 = AVAILABLE · 2 = UNAVAILABLE (exact reasons recorded)'

function formatHuman(result) {
  const lines = [`status: ${result.status}`, `hostVerified: ${result.hostVerified}`]
  for (const reason of result.reasons) lines.push(`  - ${reason}`)
  lines.push(`node: ${result.node.version} ${result.node.platform}/${result.node.arch}`)
  lines.push(`renderer: ${result.renderer.status} (${result.renderer.unmaskedRenderer ?? 'unobserved'})`)
  return lines.join('\n') + '\n'
}

/** Injectable CLI runner so the documented --renderer-observation seam is testable. */
export function runDetectCli(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv)
  if (args.help) return { exitCode: EXIT_CODES.PASS, result: null, text: USAGE + '\n' }
  const rendererObservation = parseRendererObservation(args.rendererObservation, deps.readFile ?? readFileSync)
  const detect = deps.detect ?? detectModlerHost
  const result = detect({ rendererObservation })
  const text = args.json ? JSON.stringify(result, null, 2) + '\n' : formatHuman(result)
  if (args.out) (deps.writeFile ?? writeFileSync)(resolve(args.out), text, 'utf8')
  return { exitCode: result.status === 'AVAILABLE' ? EXIT_CODES.PASS : EXIT_CODES.UNAVAILABLE, result, text }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const { exitCode, text } = runDetectCli(process.argv.slice(2))
    process.stdout.write(text)
    process.exit(exitCode)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(EXIT_CODES.USAGE)
  }
}
