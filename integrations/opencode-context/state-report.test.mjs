import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  OPENCODE_CONTEXT_ADAPTER_VERSION,
  VERIFIED_HOST_QUALIFICATION,
  applyContextHook,
} from './adapter.mjs'
import {
  OPENCODE_UNSUPPORTED_CAPABILITY,
  disable,
  enable,
  getStatus,
  loadRuntimeConfig,
  loadState,
  remove,
} from './state.mjs'
import {
  OPENCODE_REPORT_COMMAND,
  OPENCODE_UNSUPPORTED_REPORT_FILENAME,
  OPENCODE_UNSUPPORTED_REPORT_VERSION,
  buildOpenCodeUnsupportedReport,
  serializeOpenCodeUnsupportedReport,
} from './opencode-report.mjs'
import { runDemo } from './cli.mjs'
import {
  createSyntheticInspectionResult,
  createSyntheticServer,
  createSyntheticV2Host,
} from './synthetic-host.mjs'

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url))
const REPORT_PATH = join(TEST_DIR, OPENCODE_UNSUPPORTED_REPORT_FILENAME)
const SAMPLE_PATH = join(TEST_DIR, 'sample-sanitized-evidence.json')
const CLI_PATH = join(TEST_DIR, 'cli.mjs')
const profiles = []

function makeProfile() {
  const dir = mkdtempSync(join(TEST_DIR, '.test-profile-'))
  profiles.push(dir)
  return dir
}

afterEach(() => {
  while (profiles.length > 0) {
    const dir = profiles.pop()
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('manual enable/status/removal helpers', () => {
  it('defaults to disabled and reports unsupported production status', () => {
    const profileDir = makeProfile()
    const status = getStatus({ profileDir })
    expect(status).toMatchObject({
      adapterVersion: OPENCODE_CONTEXT_ADAPTER_VERSION,
      production: 'off',
      productionDefault: 'disabled',
      automaticDiscovery: false,
      manualEnableRequired: true,
      installed: false,
      stateValid: true,
      enabled: false,
      approvedServerCount: 0,
      qualifiedRealHosts: [],
      opencode: {
        client: 'opencode',
        version: '2.5.1',
        status: 'unsupported',
        capability: OPENCODE_UNSUPPORTED_CAPABILITY,
        observationLayer: 'provider-unknown',
        evidenceSource: 'read-only-local-binary-inspection',
      },
    })
    expect(status.qualification).toEqual(VERIFIED_HOST_QUALIFICATION)
    expect(loadRuntimeConfig({ profileDir })).toEqual({
      enabled: false,
      approvedServers: [],
    })
  })

  it('requires explicit enable, supports disable and removal idempotently', () => {
    const profileDir = makeProfile()
    const server = createSyntheticServer()
    const enabled = enable({
      profileDir,
      approvedServers: [server],
    })
    expect(enabled).toMatchObject({
      production: 'off',
      installed: true,
      stateValid: true,
      enabled: true,
      approvedServerCount: 1,
    })
    expect(loadRuntimeConfig({ profileDir })).toEqual({
      enabled: true,
      approvedServers: [server],
    })
    const manifest = JSON.parse(
      readFileSync(join(profileDir, 'opencode-context', 'state.json'), 'utf8'),
    )
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      enabled: true,
      productionDefault: 'disabled',
      automaticDiscovery: false,
      manifestOnly: true,
    })
    expect(JSON.stringify(manifest)).not.toContain('password')
    expect(JSON.stringify(manifest)).not.toContain('token')

    const disabled = disable({ profileDir })
    expect(disabled.enabled).toBe(false)
    expect(disabled.installed).toBe(true)
    expect(loadRuntimeConfig({ profileDir })).toEqual({
      enabled: false,
      approvedServers: [],
    })

    const removed = remove({ profileDir })
    expect(removed.removed).toBe(true)
    expect(removed.status).toMatchObject({
      installed: false,
      enabled: false,
      production: 'off',
    })
    expect(remove({ profileDir }).removed).toBe(false)
    expect(loadState({ profileDir })).toMatchObject({
      installed: false,
      valid: true,
      enabled: false,
    })
  })

  it('keeps malformed manifests disabled and passes hook through unchanged', () => {
    const profileDir = makeProfile()
    const stateDir = join(profileDir, 'opencode-context')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'state.json'), '{not valid json', 'utf8')
    const status = getStatus({ profileDir })
    expect(status).toMatchObject({
      installed: true,
      stateValid: false,
      stateError: 'malformed-state',
      enabled: false,
      production: 'off',
    })
    expect(loadRuntimeConfig({ profileDir })).toEqual({
      enabled: false,
      approvedServers: [],
    })

    const server = createSyntheticServer()
    const host = createSyntheticV2Host({ server })
    host.appendToolExchange({
      callId: 'call-malformed-state',
      originRequestId: 'mcp-malformed-state',
      result: createSyntheticInspectionResult('parts'),
    })
    const request = host.buildRequest()
    const result = applyContextHook({
      request,
      hook: host.createHook({
        callId: 'call-malformed-state',
        originRequestId: 'mcp-malformed-state',
      }),
      config: loadRuntimeConfig({ profileDir }),
    })
    expect(result.changed).toBe(false)
    expect(result.request).toBe(request)
    expect(result.decision.reason).toBe('disabled')
  })

  it('refuses automatic-discovery paths, user config paths and malformed server lists', () => {
    const server = createSyntheticServer()
    expect(() =>
      enable({
        profileDir: join(TEST_DIR, '.opencode', 'plugin'),
        approvedServers: [server],
      }),
    ).toThrowError('automatic plugin-discovery path is refused')
    expect(() =>
      enable({
        profileDir: join(TEST_DIR, '.opencode', 'plugins'),
        approvedServers: [server],
      }),
    ).toThrowError('automatic plugin-discovery path is refused')
    expect(() =>
      enable({
        profileDir: join(homedir(), '.config', 'opencode-test-refused'),
        approvedServers: [server],
      }),
    ).toThrowError('user config path is refused without explicit override')
    expect(() =>
      enable({ profileDir: makeProfile(), approvedServers: [] }),
    ).toThrowError(TypeError)
    expect(() =>
      enable({
        profileDir: makeProfile(),
        approvedServers: [{ name: 'x', version: '1', identity: '' }],
      }),
    ).toThrowError(TypeError)
    expect(() =>
      enable({
        profileDir: '',
        approvedServers: [server],
      }),
    ).toThrowError(TypeError)
  })
})

describe('OpenCode v2.5.1 unsupported report', () => {
  it('is deterministic, matches the checked-in report and keeps production off', () => {
    const report = buildOpenCodeUnsupportedReport({ version: '2.5.1' })
    const serialized = serializeOpenCodeUnsupportedReport(report)
    expect(serialized).toBe(serializeOpenCodeUnsupportedReport(buildOpenCodeUnsupportedReport()))
    expect(readFileSync(REPORT_PATH, 'utf8')).toBe(serialized)
    expect(report).toMatchObject({
      schemaVersion: 1,
      reportVersion: OPENCODE_UNSUPPORTED_REPORT_VERSION,
      adapterVersion: OPENCODE_CONTEXT_ADAPTER_VERSION,
      reproducibleCommand: OPENCODE_REPORT_COMMAND,
      scope: {
        providerCalls: 0,
        userConfigChanges: false,
        liveProjectWrites: false,
        readOnly: true,
        deterministic: true,
      },
      qualification: {
        production: 'off',
        enabledByDefault: false,
        automaticDiscovery: false,
        manualEnableRequired: true,
        qualifiedRealHosts: [],
      },
      opencode: {
        client: 'opencode',
        version: '2.5.1',
        verifiedVersion: true,
        status: 'unsupported',
        capability: OPENCODE_UNSUPPORTED_CAPABILITY,
        observationLayer: 'provider-unknown',
        evidenceSource: 'read-only-local-binary-inspection',
      },
      rollback: {
        adapterDisabledByDefault: true,
        manualExplicitToggleOnly: true,
        automaticDiscovery: false,
        userConfigTouched: false,
      },
    })
    expect(report.qualification.verifiedSyntheticQualification).toEqual(
      VERIFIED_HOST_QUALIFICATION,
    )
    expect(report.capabilityRow).toMatchObject({
      client: 'opencode',
      version: '2.5.1',
      isolatedRequestSupport: 'unknown',
      serverAttribution: 'unknown',
      observationLayer: 'provider-unknown',
      evidenceSource: 'unavailable',
    })
    expect(serialized).not.toMatch(/\/(Users|home|private|var|tmp)\//)
    expect(serialized).not.toContain('sk-')
    expect(serialized).not.toContain('SECRET')
  })

  it('is reproduced by the documented CLI command with --check', () => {
    const result = spawnSync(
      process.execPath,
      [CLI_PATH, 'report', '--version', '2.5.1', '--out', REPORT_PATH, '--check'],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('report matches')
  })

  it('runs the isolated demo with on/off/repeated-history/disabled steps', async () => {
    const profileDir = makeProfile()
    const demo = await runDemo(profileDir, null)
    expect(demo).toMatchObject({
      adapterVersion: OPENCODE_CONTEXT_ADAPTER_VERSION,
      scope: {
        simulatedLocalRequestsOnly: true,
        providerCalls: 0,
        userConfigChanges: false,
        liveProjectWrites: false,
        automaticDiscovery: false,
      },
      opencode: {
        version: '2.5.1',
        status: 'unsupported',
        production: 'off',
        qualifiedRealHosts: [],
      },
    })
    expect(demo.steps.map((step) => step.name)).toEqual([
      'off',
      'on',
      'repeated-history',
      'disabled',
    ])
    const off = demo.steps[0]
    const on = demo.steps[1]
    const repeated = demo.steps[2]
    const disabled = demo.steps[3]
    expect(off.observation).toMatchObject({
      labelCount: 0,
      jsonTextCount: 1,
      structuredContentCount: 1,
    })
    expect(on.observation).toMatchObject({
      labelCount: 1,
      jsonTextCount: 0,
      structuredContentCount: 0,
      toolCallIdMatch: true,
    })
    expect(on.changed).toBe(true)
    expect(repeated.changed).toBe(false)
    expect(repeated.decision.action).toBe('already-projected')
    expect(repeated.observation).toMatchObject({
      labelCount: 1,
      jsonTextCount: 0,
      structuredContentCount: 0,
    })
    expect(disabled.changed).toBe(false)
    expect(disabled.decision.reason).toBe('disabled')
    expect(disabled.observation).toMatchObject({
      labelCount: 0,
      jsonTextCount: 1,
      structuredContentCount: 1,
    })
    expect(demo.statuses.enabled.enabled).toBe(true)
    expect(demo.statuses.disabled.enabled).toBe(false)
    expect(demo.statuses.removed.installed).toBe(false)
    expect(demo.removal.removed).toBe(true)
    expect(demo.sink).toMatchObject({
      bind: '127.0.0.1',
      requests: 4,
      rejected: 0,
      handlerErrors: 0,
    })
    expect(off.canonical.transcriptUntouched).toBe(true)
    expect(on.canonical.transcriptUntouched).toBe(true)
    const serialized = `${JSON.stringify(demo, null, 2)}\n`
    expect(readFileSync(SAMPLE_PATH, 'utf8')).toBe(serialized)
    expect(serialized).not.toContain('Synthetic Painted Part')
    expect(serialized).not.toMatch(/\/(Users|home|private|var|tmp)\//)
  })
})
