#!/usr/bin/env node
/**
 * Verify the MCP helper that a host configuration actually launches.
 *
 * Reads `command[0]` from an OpenCode configuration (`mcp.servers.<name>.command`,
 * the shape copied by the Agent access panel) or accepts an explicit
 * `--helper <path>`, then runs `modler-mcp-diagnose --expected-schema-dir`
 * against the checkout schema directory. No environment-specific path is
 * stored in the repository.
 *
 * The report keeps two verdicts separate:
 *   - a stale helper: the executable itself differs from this checkout and
 *     needs a rebuild (the bundled app for a packaged helper, or the staged
 *     sidecar for a development helper) plus a host reload; exit 1.
 *   - a cached host catalog: the helper matches the checkout, but the
 *     host-reported `--host-tools` list is missing names. Reload the host and
 *     start a fresh session instead of rebuilding; exit 0.
 *
 * Usage:
 *   npm run mcp:verify -- --config opencode.json
 *   npm run mcp:verify -- --helper "/path/to/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
 *   npm run mcp:verify -- --config opencode.json \
 *     --host-tools inspect_scene,apply_edits,render_scene,export_scene
 *
 * Options:
 *   --config <path>         OpenCode config (default: ./opencode.json)
 *   --helper <path>         Helper executable; skips --config
 *   --server <name>         Server key under mcp.servers (default: lowpoly_modler)
 *   --catalog-profile <p>   Expected sidecar catalog profile (`compact` default or
 *                           `full`); inferred from command args when omitted
 *   --host-tools <a,b,...>  Tool names the host session currently reports
 *   --diagnose <path>       Use this modler-mcp-diagnose instead of cargo run
 *   --timeout-secs <n>      Diagnostic deadline (default: 20)
 *   --json                  Print one JSON result object
 *   --help                  Show this help
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const SCHEMA_DIR = path.join(ROOT, 'src-tauri', 'crates', 'modler-mcp', 'schema')
const MANIFEST = path.join(ROOT, 'src-tauri', 'Cargo.toml')
export const DEFAULT_SERVER = 'lowpoly_modler'

const USAGE = `usage: verify-configured-mcp [--config <path> | --helper <path>]
                               [--server <name>] [--catalog-profile <full|compact>]
                               [--host-tools <a,b,...>]
                               [--diagnose <path>] [--timeout-secs <n>] [--json]
       verify-configured-mcp --help

exit codes: 0 = configured helper matches checkout (host catalog may need reload)
            1 = configured helper is stale (rebuild + reload host)
            2 = diagnostic failure or invalid input`

function optionValue(argv, index, flag) {
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

export function parseArgs(argv, cwd = process.cwd()) {
  const options = {
    config: null,
    helper: null,
    server: DEFAULT_SERVER,
    catalogProfile: null,
    hostTools: [],
    diagnose: null,
    timeoutSecs: 20,
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--config') {
      options.config = path.resolve(cwd, optionValue(argv, index, arg))
      index += 1
    } else if (arg === '--helper') {
      options.helper = path.resolve(cwd, optionValue(argv, index, arg))
      index += 1
    } else if (arg === '--server') {
      options.server = optionValue(argv, index, arg)
      index += 1
    } else if (arg === '--catalog-profile') {
      const value = optionValue(argv, index, arg)
      if (value !== 'full' && value !== 'compact') {
        throw new Error('--catalog-profile must be full or compact')
      }
      options.catalogProfile = value
      index += 1
    } else if (arg === '--host-tools') {
      options.hostTools = optionValue(argv, index, arg)
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
      index += 1
    } else if (arg === '--diagnose') {
      options.diagnose = path.resolve(cwd, optionValue(argv, index, arg))
      index += 1
    } else if (arg === '--timeout-secs') {
      const value = optionValue(argv, index, arg)
      if (!/^\d+$/.test(value)) throw new Error('--timeout-secs must be a non-negative integer')
      options.timeoutSecs = Number(value)
      index += 1
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}\n${USAGE}`)
    }
  }
  if (options.helper && options.config) {
    throw new Error('pass either --helper or --config, not both')
  }
  if (!options.helper && !options.config) {
    options.config = path.resolve(cwd, 'opencode.json')
  }
  return options
}

/** Read `command` from one OpenCode `mcp.servers` entry. */
export function extractConfiguredCommand(config, serverName = DEFAULT_SERVER) {
  const servers = config?.mcp?.servers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('OpenCode config has no mcp.servers object')
  }
  const entry = servers[serverName]
  if (!entry || typeof entry !== 'object') {
    const available = Object.keys(servers).join(', ') || '(none)'
    throw new Error(`OpenCode config has no mcp.servers.${serverName} entry (found: ${available})`)
  }
  const command = entry.command
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error(`mcp.servers.${serverName}.command must be a non-empty argv array`)
  }
  if (command.some((part) => typeof part !== 'string' || part.trim() === '')) {
    throw new Error(`mcp.servers.${serverName}.command entries must be non-blank strings`)
  }
  return {
    serverName,
    helper: command[0],
    helperArgs: command.slice(1),
  }
}

/** Infer the sidecar catalog profile from configured helper argv. */
export function catalogProfileFromArgs(helperArgs = [], envProfile) {
  let profile = envProfile === 'full' ? 'full' : 'compact'
  for (let index = 0; index < helperArgs.length; index += 1) {
    const arg = helperArgs[index]
    if (arg === '--profile') {
      const value = helperArgs[index + 1]
      if (value === 'full' || value === 'compact') profile = value
      index += 1
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length)
      if (value === 'full' || value === 'compact') profile = value
    }
  }
  return profile
}

export function buildDiagnoseArgv({
  helper,
  helperArgs = [],
  hostTools = [],
  timeoutSecs = 20,
  schemaDir = SCHEMA_DIR,
  catalogProfile = catalogProfileFromArgs(helperArgs),
}) {
  const args = [
    '--json',
    '--timeout-secs',
    String(timeoutSecs),
    '--expected-schema-dir',
    schemaDir,
  ]
  args.push('--catalog-profile', catalogProfile)
  if (hostTools.length > 0) args.push('--host-tools', hostTools.join(','))
  args.push('--helper', helper)
  for (const helperArg of helperArgs) args.push('--helper-arg', helperArg)
  return args
}

export function remediationForHelper(helper, remediation) {
  if (remediation?.restageCommand && remediation?.restartInstruction) {
    return {
      rebuild: remediation.restageCommand,
      reload: remediation.restartInstruction,
      bundledApp: /\.app\/Contents\/MacOS\/|\/bundle\/macos\//.test(helper),
    }
  }
  const bundledApp = /\.app\/Contents\/MacOS\/|\/bundle\/macos\//.test(helper)
  const profile = helper.includes('release') ? 'release' : 'debug'
  return {
    rebuild: bundledApp ? 'npm run desktop:build' : `npm run desktop:stage-mcp -- --profile ${profile}`,
    reload:
      'restart the desktop app, or run `opencode reload` (or `opencode service restart`), ' +
      'then start a fresh session so the host re-reads tools/list',
    bundledApp,
  }
}

function describeMismatch(mismatch) {
  const field = mismatch.field ? `.${mismatch.field}` : ''
  return `${mismatch.kind} ${mismatch.target}${field}: expected ${mismatch.expected}, advertised ${mismatch.actual}`
}

function list(names) {
  return names && names.length > 0 ? names.join(', ') : '(none)'
}

export function classifyDiagnosis(report) {
  const hostMissing = report.host?.missingFromHost ?? []
  if (report.compatible === true) {
    return hostMissing.length > 0 ? 'cached-host-catalog' : 'helper-current'
  }
  return 'stale-helper'
}

export function formatResult({ kind, helper, serverName, report }) {
  const lines = [`helper: ${helper}`]
  if (serverName) lines.push(`configured server: ${serverName}`)
  const capabilities = report.advertisedCapabilities
  const tools = report.advertisedTools ?? []
  const commands = capabilities?.commandCount ?? 0
  const host = report.host
  const hostMissing = host?.missingFromHost ?? []
  const catalogProfile = report.expectedCatalogProfile ?? 'compact'

  if (kind === 'helper-current' || kind === 'cached-host-catalog') {
    lines.push(
      `helper verdict: current — matches checkout (${tools.length} tools, ${commands} commands, ` +
        `catalog ${catalogProfile}, apply_edits schema ${report.schemaStatus}, build identity ${report.identityStatus})`,
    )
    if (!host) {
      lines.push(
        'host catalog: not checked (pass --host-tools <names-from-host> to compare a cached host catalog)',
      )
    } else if (hostMissing.length === 0 && (host.extraInHost ?? []).length === 0) {
      lines.push(`host catalog: current (${host.providedTools.length} reported tools match)`)
    } else {
      lines.push(
        `host catalog: ${hostMissing.length > 0 ? 'STALE CACHE' : 'has unexpected names'} — ` +
          `helper is current; missing from host list: ${list(hostMissing)}`,
      )
      if ((host.extraInHost ?? []).length > 0) {
        lines.push(`host extra names (informational): ${list(host.extraInHost)}`)
      }
      lines.push(
        'action: do not rebuild the helper; run `opencode reload` (or `opencode service restart`), ' +
          'wait for `opencode mcp list` to show connected, then start a fresh session',
      )
    }
    return lines
  }

  if (kind === 'stale-helper') {
    const remediation = remediationForHelper(helper, report.remediation)
    lines.push(
      `helper verdict: STALE — differs from this checkout (${tools.length} advertised tools, ` +
        `${report.expectedTools.length} expected; ${commands}/${report.expectedCapabilities?.commandCount ?? '?'} commands, catalog ${catalogProfile})`,
    )
    lines.push(`missing from helper: ${list(report.missingTools)}`)
    if ((report.extraTools ?? []).length > 0) {
      lines.push(`extra in helper: ${list(report.extraTools)}`)
    }
    lines.push(
      `apply_edits schema: ${report.schemaStatus} ` +
        `(advertised ${report.advertisedSchemaFingerprint ?? '(none)'}, expected ${report.expectedSchemaFingerprint})`,
    )
    const mismatches = report.capabilityMismatches ?? []
    if (mismatches.length > 0) {
      lines.push(`capability mismatches (${mismatches.length}${report.capabilityMismatchesTruncated ? ', truncated' : ''}):`)
      for (const mismatch of mismatches.slice(0, 8)) lines.push(`  - ${describeMismatch(mismatch)}`)
      if (mismatches.length > 8) lines.push(`  - (${mismatches.length - 8} more; pass --json for all)`)
    }
    lines.push(`rebuild helper: ${remediation.rebuild}`)
    if (remediation.bundledApp && remediation.rebuild.includes('desktop:build')) {
      lines.push(
        'rebuild note: replace any copied Lowpoly Modler.app with the rebuilt bundle before restarting the app',
      )
    }
    lines.push(`reload host: ${remediation.reload}`)
    if (host && hostMissing.length > 0) {
      lines.push(`host catalog also missing: ${list(hostMissing)} (reload the host after rebuilding)`)
    }
    return lines
  }

  return lines
}

function defaultRunDiagnose({ diagnosePath, argv, cwd, env, spawnSyncImpl = spawnSync }) {
  const command = diagnosePath ?? env.CARGO ?? 'cargo'
  const args = diagnosePath
    ? argv
    : [
        'run',
        '--quiet',
        '--manifest-path',
        MANIFEST,
        '--package',
        'modler-mcp',
        '--bin',
        'modler-mcp-diagnose',
        '--',
        ...argv,
      ]
  return spawnSyncImpl(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export function runVerification(options, deps = {}) {
  const cwd = deps.cwd ?? process.cwd()
  const env = deps.env ?? process.env
  const readTextFile =
    deps.readTextFile ?? ((filePath) => readFileSync(filePath, 'utf8'))
  const runDiagnose = deps.runDiagnose ?? defaultRunDiagnose
  const spawnSyncImpl = deps.spawnSync ?? spawnSync

  let helper = options.helper
  let helperArgs = []
  let serverName = null
  if (!helper) {
    const configPath = options.config ?? path.resolve(cwd, 'opencode.json')
    const text = readTextFile(configPath)
    let config
    try {
      config = JSON.parse(text)
    } catch (error) {
      throw new Error(`could not parse ${configPath} as JSON: ${error.message}`)
    }
    const extracted = extractConfiguredCommand(config, options.server ?? DEFAULT_SERVER)
    helper = extracted.helper
    helperArgs = extracted.helperArgs
    serverName = extracted.serverName
  }
  const argv = buildDiagnoseArgv({
    helper,
    helperArgs,
    hostTools: options.hostTools ?? [],
    timeoutSecs: options.timeoutSecs ?? 20,
    schemaDir: deps.schemaDir ?? SCHEMA_DIR,
    catalogProfile: options.catalogProfile ?? catalogProfileFromArgs(helperArgs, env.MODLER_MCP_PROFILE),
  })
  const result = runDiagnose({
    diagnosePath: options.diagnose,
    argv,
    cwd,
    env,
    spawnSyncImpl,
  })
  if (result?.error) {
    const lines = [
      `helper: ${helper}`,
      `diagnostic failed (spawn-failed): ${result.error.message}`,
      'action: build modler-mcp-diagnose or pass --diagnose <path>',
    ]
    return { exitCode: 2, kind: 'diagnostic-error', helper, serverName, lines, report: null }
  }
  const stdout = (result.stdout ?? '').trim()
  if (!stdout) {
    const stderr = (result.stderr ?? '').trim()
    const lines = [
      `helper: ${helper}`,
      `diagnostic failed (${result.status === 2 ? 'invalid input or spawn failure' : 'no report'}): ` +
        `${stderr || `exit status ${result.status}`}`,
    ]
    return { exitCode: 2, kind: 'diagnostic-error', helper, serverName, lines, report: null }
  }
  let report
  try {
    report = JSON.parse(stdout)
  } catch (error) {
    const lines = [
      `helper: ${helper}`,
      `diagnostic failed (bad-report): output was not JSON: ${error.message}`,
    ]
    return { exitCode: 2, kind: 'diagnostic-error', helper, serverName, lines, report: null }
  }
  if (report.ok === false || result.status === 2) {
    const lines = [
      `helper: ${helper}`,
      `diagnostic failed (${report.errorKind ?? 'unknown'}): ${report.error ?? 'no detail'}`,
      `action: check \`test -x "${helper}"\`, then rebuild the matching helper`,
    ]
    return { exitCode: 2, kind: 'diagnostic-error', helper, serverName, lines, report }
  }
  const kind = classifyDiagnosis(report)
  const exitCode = kind === 'stale-helper' ? 1 : 0
  const lines = formatResult({ kind, helper, serverName, report })
  return { exitCode, kind, helper, serverName, lines, report }
}

function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`verify-configured-mcp: ${error.message}`)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  let result
  try {
    result = runVerification(options)
  } catch (error) {
    console.error(`verify-configured-mcp: ${error.message}`)
    return 2
  }
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: result.exitCode === 0,
          exitCode: result.exitCode,
          kind: result.kind,
          helper: result.helper,
          serverName: result.serverName,
          lines: result.lines,
          report: result.report,
        },
        null,
        2,
      ),
    )
  } else {
    console.log(result.lines.join('\n'))
  }
  return result.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
