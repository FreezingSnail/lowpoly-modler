/**
 * Offline tests for the configured-helper verification script.
 *
 * The diagnostic process is injected: these tests pin config extraction,
 * the exact `modler-mcp-diagnose --expected-schema-dir` invocation, and the
 * split between a stale helper and a cached host catalog. No real helper,
 * app or network is used.
 */
import { describe, expect, it } from 'vitest'
import {
  buildDiagnoseArgv,
  catalogProfileFromArgs,
  classifyDiagnosis,
  extractConfiguredCommand,
  formatResult,
  parseArgs,
  runVerification,
  SCHEMA_DIR,
} from './verify-configured-mcp.mjs'

const TOOLS = [
  'inspect_scene',
  'apply_edits',
  'render_scene',
  'export_scene',
  'save_project',
  'snapshot_project',
  'new_project',
  'open_project',
  'import_model',
  'insert_component',
  'bake_surface_normals',
  'assign_normal_map',
  'get_modeling_reference',
]

const PACKAGED_HELPER =
  '/Users/example/Applications/Lowpoly Modler.app/Contents/MacOS/modler-mcp'

function config(helper = PACKAGED_HELPER) {
  return {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        lowpoly_modler: {
          type: 'local',
          command: [helper],
          codemode: false,
        },
      },
    },
  }
}

function currentReport({ hostMissing = [], hostProvided = null, extraInHost = [] } = {}) {
  return {
    helper: PACKAGED_HELPER,
    compatible: true,
    advertisedTools: TOOLS,
    expectedTools: TOOLS,
    missingTools: [],
    extraTools: [],
    schemaStatus: 'match',
    identityStatus: 'match',
    advertisedSchemaFingerprint: '1111111111111111',
    expectedSchemaFingerprint: '1111111111111111',
    advertisedCapabilities: { commandCount: 121 },
    expectedCapabilities: { commandCount: 121 },
    capabilityMismatches: [],
    capabilityMismatchesTruncated: false,
    remediation: null,
    host: hostProvided
      ? {
          providedTools: hostProvided,
          missingFromHost: hostMissing,
          extraInHost,
        }
      : null,
  }
}

function staleReport({ helper = PACKAGED_HELPER, restageCommand = 'npm run desktop:build' } = {}) {
  return {
    helper,
    compatible: false,
    advertisedTools: TOOLS.slice(0, 4),
    expectedTools: TOOLS,
    missingTools: TOOLS.slice(4),
    extraTools: [],
    schemaStatus: 'drift',
    identityStatus: 'missing',
    advertisedSchemaFingerprint: null,
    expectedSchemaFingerprint: '1111111111111111',
    advertisedCapabilities: { commandCount: 19 },
    expectedCapabilities: { commandCount: 121 },
    capabilityMismatches: [
      {
        kind: 'missing-command',
        target: 'assign-normal-map',
        field: null,
        expected: 'present',
        actual: 'absent',
      },
    ],
    capabilityMismatchesTruncated: true,
    remediation: {
      restageCommand,
      restartInstruction:
        'restart the desktop app, or run `opencode reload` (or `opencode service restart`) ' +
        'in OpenCode, then start a fresh session so the host re-reads tools/list; keep the same helper path',
    },
    host: null,
  }
}

function fakeDiagnose(report, status = undefined) {
  const calls = []
  const runDiagnose = (input) => {
    calls.push(input)
    const resolvedStatus =
      status ?? (report.compatible === true || report.kind === 'failure' ? 0 : 1)
    return {
      status: resolvedStatus,
      stdout: JSON.stringify(report),
      stderr: '',
    }
  }
  return { calls, runDiagnose }
}

const HOST_TOOLS = TOOLS.join(',')

describe('verify-configured-mcp config and argv', () => {
  it('extracts command[0] and ordered argv with spaces preserved', () => {
    const extracted = extractConfiguredCommand(config())
    expect(extracted).toEqual({
      serverName: 'lowpoly_modler',
      helper: PACKAGED_HELPER,
      helperArgs: [],
    })
    const withArgs = extractConfiguredCommand({
      mcp: {
        servers: {
          lowpoly_modler: {
            command: ['/tmp/My Helper.app/Contents/MacOS/modler-mcp', '--flag', 'value'],
          },
        },
      },
    })
    expect(withArgs.helper).toBe('/tmp/My Helper.app/Contents/MacOS/modler-mcp')
    expect(withArgs.helperArgs).toEqual(['--flag', 'value'])
  })

  it('rejects missing or malformed server commands with the expected shape', () => {
    expect(() => extractConfiguredCommand({})).toThrow(/mcp\.servers object/)
    expect(() => extractConfiguredCommand({ mcp: { servers: {} } })).toThrow(
      /mcp\.servers\.lowpoly_modler/,
    )
    expect(() =>
      extractConfiguredCommand({
        mcp: { servers: { lowpoly_modler: { command: [] } } },
      }),
    ).toThrow(/non-empty argv array/)
    expect(() =>
      extractConfiguredCommand({
        mcp: { servers: { lowpoly_modler: { command: ['/ok', ''] } } },
      }),
    ).toThrow(/non-blank strings/)
  })

  it('builds diagnose argv with checkout schema and host list', () => {
    const argv = buildDiagnoseArgv({
      helper: PACKAGED_HELPER,
      helperArgs: ['--helper-arg-test'],
      hostTools: ['inspect_scene', 'apply_edits'],
      timeoutSecs: 7,
    })
    expect(argv).toEqual([
      '--json',
      '--timeout-secs',
      '7',
      '--expected-schema-dir',
      SCHEMA_DIR,
      '--catalog-profile',
      'compact',
      '--host-tools',
      'inspect_scene,apply_edits',
      '--helper',
      PACKAGED_HELPER,
      '--helper-arg',
      '--helper-arg-test',
    ])
    expect(SCHEMA_DIR.endsWith('/src-tauri/crates/modler-mcp/schema')).toBe(true)
  })

  it('infers and forwards the compact catalog profile from helper argv', () => {
    expect(catalogProfileFromArgs([])).toBe('compact')
    expect(catalogProfileFromArgs([], 'full')).toBe('full')
    expect(catalogProfileFromArgs(['--profile=compact'], 'full')).toBe('compact')
    expect(catalogProfileFromArgs(['--profile', 'compact'])).toBe('compact')
    expect(catalogProfileFromArgs(['--profile=compact'])).toBe('compact')
    expect(catalogProfileFromArgs(['--profile', 'full'])).toBe('full')
    const full = buildDiagnoseArgv({
      helper: PACKAGED_HELPER,
      helperArgs: ['--profile', 'full'],
      timeoutSecs: 20,
    })
    expect(full[full.indexOf('--catalog-profile') + 1]).toBe('full')

    const argv = buildDiagnoseArgv({
      helper: PACKAGED_HELPER,
      helperArgs: ['--profile', 'compact'],
      timeoutSecs: 20,
    })
    expect(argv).toEqual([
      '--json',
      '--timeout-secs',
      '20',
      '--expected-schema-dir',
      SCHEMA_DIR,
      '--catalog-profile',
      'compact',
      '--helper',
      PACKAGED_HELPER,
      '--helper-arg',
      '--profile',
      '--helper-arg',
      'compact',
    ])

    const fake = fakeDiagnose(currentReport())
    const result = runVerification(
      { config: '/work/opencode.json', server: 'lowpoly_modler', hostTools: [], timeoutSecs: 20 },
      {
        cwd: '/work',
        readTextFile: () =>
          JSON.stringify({
            mcp: {
              servers: {
                lowpoly_modler: {
                  command: [PACKAGED_HELPER, '--profile', 'compact'],
                },
              },
            },
          }),
        runDiagnose: fake.runDiagnose,
      },
    )
    expect(result.exitCode).toBe(0)
    expect(fake.calls[0].argv).toContain('--catalog-profile')
    expect(fake.calls[0].argv[fake.calls[0].argv.indexOf('--catalog-profile') + 1]).toBe(
      'compact',
    )
  })

  it('parses config, helper, host list and rejects conflicting sources', () => {
    const options = parseArgs(
      ['--config', 'opencode.json', '--host-tools', 'inspect_scene, apply_edits', '--json'],
      '/work',
    )
    expect(options.config).toBe('/work/opencode.json')
    expect(options.hostTools).toEqual(['inspect_scene', 'apply_edits'])
    expect(options.json).toBe(true)
    expect(() => parseArgs(['--config', 'a.json', '--helper', 'b'], '/work')).toThrow(
      /either --helper or --config/,
    )
    expect(() => parseArgs(['--timeout-secs', 'soon'], '/work')).toThrow(
      /non-negative integer/,
    )
  })
})

describe('verify-configured-mcp distinguishes cached host catalog from stale helper', () => {
  const reportMissingFour = currentReport({
    hostProvided: TOOLS.slice(0, 4),
    hostMissing: TOOLS.slice(4),
  })

  it('reads the OpenCode config and invokes diagnose with --expected-schema-dir', () => {
    const fake = fakeDiagnose(currentReport())
    const result = runVerification(
      { config: '/work/opencode.json', server: 'lowpoly_modler', hostTools: [], timeoutSecs: 20 },
      {
        cwd: '/work',
        readTextFile: () => JSON.stringify(config()),
        runDiagnose: fake.runDiagnose,
      },
    )
    expect(result.exitCode).toBe(0)
    expect(result.kind).toBe('helper-current')
    expect(result.serverName).toBe('lowpoly_modler')
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0].argv).toEqual([
      '--json',
      '--timeout-secs',
      '20',
      '--expected-schema-dir',
      SCHEMA_DIR,
      '--catalog-profile',
      'compact',
      '--helper',
      PACKAGED_HELPER,
    ])
  })

  it('reports a cached host catalog without blaming a current helper', () => {
    const fake = fakeDiagnose(reportMissingFour)
    const result = runVerification(
      {
        helper: PACKAGED_HELPER,
        hostTools: TOOLS.slice(0, 4),
        timeoutSecs: 20,
      },
      { cwd: '/work', runDiagnose: fake.runDiagnose },
    )
    expect(result.exitCode).toBe(0)
    expect(result.kind).toBe('cached-host-catalog')
    expect(result.lines[0]).toBe(`helper: ${PACKAGED_HELPER}`)
    expect(result.lines.join('\n')).toContain('helper verdict: current')
    expect(result.lines.join('\n')).toContain('STALE CACHE')
    expect(result.lines.join('\n')).toContain('do not rebuild the helper')
    expect(result.lines.join('\n')).toContain('opencode reload')
    expect(result.lines.join('\n')).toContain('fresh session')
    expect(result.lines.join('\n')).toContain('bake_surface_normals')
    expect(result.lines.join('\n')).not.toContain('rebuild helper:')
  })

  it('reports a stale helper with rebuild and host reload instructions', () => {
    const fake = fakeDiagnose(staleReport())
    const result = runVerification(
      { helper: PACKAGED_HELPER, hostTools: [], timeoutSecs: 20 },
      { cwd: '/work', runDiagnose: fake.runDiagnose },
    )
    expect(result.exitCode).toBe(1)
    expect(result.kind).toBe('stale-helper')
    const text = result.lines.join('\n')
    expect(text).toContain('helper verdict: STALE')
    expect(text).toContain('missing from helper:')
    expect(text).toContain('get_modeling_reference')
    expect(text).toContain('rebuild helper: npm run desktop:build')
    expect(text).toContain('replace any copied Lowpoly Modler.app')
    expect(text).toContain('reload host:')
    expect(text).toContain('opencode reload')
    expect(text).toContain('fresh session')
  })

  it('falls back to app rebuild or sidecar staging when remediation is absent', () => {
    const packaged = staleReport()
    packaged.remediation = null
    const fake = fakeDiagnose(packaged)
    const appResult = runVerification(
      { helper: PACKAGED_HELPER, hostTools: [], timeoutSecs: 20 },
      { cwd: '/work', runDiagnose: fake.runDiagnose },
    )
    expect(appResult.exitCode).toBe(1)
    expect(appResult.lines.join('\n')).toContain('rebuild helper: npm run desktop:build')

    const staged = staleReport({
      helper: '/work/src-tauri/target/debug/modler-mcp',
    })
    staged.remediation = null
    const stagedResult = runVerification(
      { helper: staged.helper, hostTools: [], timeoutSecs: 20 },
      { cwd: '/work', runDiagnose: fakeDiagnose(staged).runDiagnose },
    )
    expect(stagedResult.lines.join('\n')).toContain(
      'rebuild helper: npm run desktop:stage-mcp -- --profile debug',
    )
  })

  it('reports clean helper and host as current', () => {
    const report = currentReport({ hostProvided: TOOLS, hostMissing: [] })
    const result = runVerification(
      { helper: PACKAGED_HELPER, hostTools: TOOLS, timeoutSecs: 20 },
      { cwd: '/work', runDiagnose: fakeDiagnose(report).runDiagnose },
    )
    expect(result.exitCode).toBe(0)
    expect(classifyDiagnosis(report)).toBe('helper-current')
    expect(result.lines.join('\n')).toContain('host catalog: current')
  })

  it('returns exit 2 with an actionable message on diagnostic failure', () => {
    const result = runVerification(
      { helper: PACKAGED_HELPER, hostTools: [], timeoutSecs: 20 },
      {
        cwd: '/work',
        runDiagnose: () => ({
          status: 2,
          stdout: JSON.stringify({
            ok: false,
            errorKind: 'spawn-failed',
            error: 'spawn failed: No such file or directory',
          }),
          stderr: '',
        }),
      },
    )
    expect(result.exitCode).toBe(2)
    expect(result.kind).toBe('diagnostic-error')
    const text = result.lines.join('\n')
    expect(text).toContain('spawn-failed')
    expect(text).toContain('test -x')
  })

  it('formats host cache from a report directly', () => {
    const report = currentReport({
      hostProvided: TOOLS.slice(0, 4),
      hostMissing: TOOLS.slice(4),
    })
    expect(classifyDiagnosis(report)).toBe('cached-host-catalog')
    const lines = formatResult({
      kind: 'cached-host-catalog',
      helper: PACKAGED_HELPER,
      report,
    })
    expect(lines.join('\n')).toContain('host catalog: STALE CACHE')
    expect(report.host.missingFromHost).toHaveLength(9)
  })

  it('full 13-tool host list matches the checkout catalog', () => {
    expect(HOST_TOOLS.split(',')).toEqual(TOOLS)
    expect(TOOLS).toHaveLength(13)
  })
})
