#!/usr/bin/env node
/**
 * Manual CLI for the opt-in OpenCode context adapter.
 *
 * Commands:
 *   status  --profile <explicit-dir>
 *   enable  --profile <explicit-dir> --server <name>:<version>:<identity> [...]
 *   disable --profile <explicit-dir>
 *   remove  --profile <explicit-dir>
 *   report  [--version 2.5.1] [--out <path>] [--check]
 *   demo    --profile <explicit-dir> [--out <path>]
 *
 * No automatic discovery, no provider calls and no default user-config writes.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  OPENCODE_CONTEXT_ADAPTER_VERSION,
  VERIFIED_HOST_QUALIFICATION,
} from './adapter.mjs'
import {
  disable,
  enable,
  getStatus,
  loadRuntimeConfig,
  remove,
} from './state.mjs'
import {
  buildOpenCodeUnsupportedReport,
  serializeOpenCodeUnsupportedReport,
} from './opencode-report.mjs'
import {
  createSyntheticInspectionResult,
  createSyntheticServer,
  createSyntheticV2Host,
  sendHookRequestToSink,
} from './synthetic-host.mjs'
import {
  MODEL_SINK_BIND,
  startModelSink,
} from '../../scripts/benchmark/local-model-sink.mjs'

function parseArgs(argv) {
  const positionals = []
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const key = arg.slice(2)
    if (key === 'check') {
      options.check = true
      continue
    }
    if (key === 'help') {
      options.help = true
      continue
    }
    const value = argv[index + 1]
    index += 1
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`argument --${key} requires a value`)
    }
    if (key === 'server') {
      if (!Array.isArray(options.server)) options.server = []
      options.server.push(value)
    } else {
      options[key] = value
    }
  }
  return { positionals, options }
}

function parseServerSpec(spec) {
  if (typeof spec !== 'string') throw new Error('invalid server spec')
  const first = spec.indexOf(':')
  const second = spec.indexOf(':', first + 1)
  if (first <= 0 || second <= first + 1 || second === spec.length - 1) {
    throw new Error('server spec must be <name>:<version>:<identity>')
  }
  const parts = [spec.slice(0, first), spec.slice(first + 1, second), spec.slice(second + 1)]
  if (parts.some((part) => part.includes(':'))) {
    throw new Error('server identity must not contain colons')
  }
  return { name: parts[0], version: parts[1], identity: parts[2] }
}

function requireProfile(options) {
  if (typeof options.profile !== 'string' || options.profile.length === 0) {
    throw new Error('--profile <explicit-dir> is required')
  }
  return options.profile
}

function writeOut(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

async function runDemo(profileDir, outPath) {
  const server = createSyntheticServer()
  const host = createSyntheticV2Host({ server })
  host.appendToolExchange({
    callId: 'call-synthetic-face-page',
    originRequestId: 'mcp-synthetic-face-page',
    result: createSyntheticInspectionResult('faces', {
      nextCursor: { revision: 7, offset: 6 },
    }),
  })
  const hook = host.createHook({
    callId: 'call-synthetic-face-page',
    originRequestId: 'mcp-synthetic-face-page',
  })
  const expected = {
    serverIdentity: server.identity,
    toolCallId: 'call-synthetic-face-page',
    originRequestId: 'mcp-synthetic-face-page',
  }
  const steps = []
  const sink = await startModelSink({
    onRequest: () => {},
  })
  try {
    const offConfig = { enabled: false, approvedServers: [server] }
    const offRequest = host.buildRequest({ requestId: 'req-off' })
    const off = await sendHookRequestToSink({
      sinkUrl: sink.url,
      host,
      request: offRequest,
      hook,
      config: offConfig,
      expected,
    })
    steps.push({
      name: 'off',
      changed: off.changed,
      decision: off.decision,
      observation: off.observation,
      canonical: off.canonical,
    })

    enable({ profileDir, approvedServers: [server] })
    const enabledStatus = getStatus({ profileDir })
    const onConfig = loadRuntimeConfig({ profileDir })
    const onRequest = host.buildRequest({ requestId: 'req-on' })
    const on = await sendHookRequestToSink({
      sinkUrl: sink.url,
      host,
      request: onRequest,
      hook,
      config: onConfig,
      expected,
    })
    steps.push({
      name: 'on',
      changed: on.changed,
      decision: on.decision,
      observation: on.observation,
      canonical: on.canonical,
    })

    const repeat = await sendHookRequestToSink({
      sinkUrl: sink.url,
      host,
      request: on.outgoing,
      hook,
      config: onConfig,
      expected,
    })
    steps.push({
      name: 'repeated-history',
      changed: repeat.changed,
      decision: repeat.decision,
      observation: repeat.observation,
      canonical: repeat.canonical,
    })

    disable({ profileDir })
    const disabledStatus = getStatus({ profileDir })
    const disabledConfig = loadRuntimeConfig({ profileDir })
    const disabledRequest = host.buildRequest({ requestId: 'req-disabled' })
    const disabled = await sendHookRequestToSink({
      sinkUrl: sink.url,
      host,
      request: disabledRequest,
      hook,
      config: disabledConfig,
      expected,
    })
    steps.push({
      name: 'disabled',
      changed: disabled.changed,
      decision: disabled.decision,
      observation: disabled.observation,
      canonical: disabled.canonical,
    })

    const removal = remove({ profileDir })
    const afterRemoval = getStatus({ profileDir })
    const report = buildOpenCodeUnsupportedReport()
    const demo = {
      schemaVersion: 1,
      demoVersion: 'opencode-context-c6-demo-v1',
      adapterVersion: OPENCODE_CONTEXT_ADAPTER_VERSION,
      scope: {
        simulatedLocalRequestsOnly: true,
        providerCalls: 0,
        userConfigChanges: false,
        liveProjectWrites: false,
        automaticDiscovery: false,
      },
      qualification: VERIFIED_HOST_QUALIFICATION,
      serverIdentity: server.identity,
      statuses: {
        enabled: enabledStatus,
        disabled: disabledStatus,
        removed: afterRemoval,
      },
      removal: { removed: removal.removed },
      steps,
      sink: {
        bind: MODEL_SINK_BIND,
        requests: sink.stats().requests,
        rejected: sink.stats().rejected,
        handlerErrors: sink.stats().handlerErrors,
      },
      opencode: {
        version: report.opencode.version,
        status: report.opencode.status,
        production: report.qualification.production,
        qualifiedRealHosts: report.qualification.qualifiedRealHosts,
      },
    }
    const serialized = `${JSON.stringify(demo, null, 2)}\n`
    if (outPath) writeOut(outPath, serialized)
    return demo
  } finally {
    await sink.close()
  }
}

async function main(argv) {
  const { positionals, options } = parseArgs(argv)
  const command = positionals[0] ?? (options.help ? 'help' : null)
  if (command === 'help' || options.help || command === null) {
    process.stdout.write(
      'Usage: cli.mjs <status|enable|disable|remove|report|demo> [arguments]\n',
    )
    return 0
  }
  if (command === 'status') {
    const status = getStatus({ profileDir: requireProfile(options) })
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    return 0
  }
  if (command === 'enable') {
    const profileDir = requireProfile(options)
    const servers = (options.server ?? []).map(parseServerSpec)
    if (servers.length === 0) {
      throw new Error('--server <name>:<version>:<identity> is required')
    }
    const status = enable({
      profileDir,
      approvedServers: servers,
      allowUserConfig: options['allow-user-config'] === 'true',
    })
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    return 0
  }
  if (command === 'disable') {
    const status = disable({
      profileDir: requireProfile(options),
      allowUserConfig: options['allow-user-config'] === 'true',
    })
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    return 0
  }
  if (command === 'remove') {
    const result = remove({
      profileDir: requireProfile(options),
      allowUserConfig: options['allow-user-config'] === 'true',
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }
  if (command === 'report') {
    const version = options.version ?? '2.5.1'
    const report = buildOpenCodeUnsupportedReport({ version })
    const serialized = serializeOpenCodeUnsupportedReport(report)
    if (options.out) {
      if (options.check) {
        const existing = readFileSync(options.out, 'utf8')
        if (existing !== serialized) {
          process.stderr.write('report mismatch\n')
          return 1
        }
        process.stdout.write(`report matches ${options.out}\n`)
        return 0
      }
      writeOut(options.out, serialized)
      process.stdout.write(`wrote ${options.out}\n`)
      return 0
    }
    process.stdout.write(serialized)
    return 0
  }
  if (command === 'demo') {
    const profileDir = requireProfile(options)
    const demo = await runDemo(profileDir, options.out ?? null)
    process.stdout.write(
      `demo: steps=${demo.steps.length} sinkRequests=${demo.sink.requests} opencode=${demo.opencode.version}/${demo.opencode.status} production=${demo.opencode.production}\n`,
    )
    return 0
  }
  throw new Error(`unknown command: ${command}`)
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(
      `error: ${error instanceof Error ? error.message : 'opencode context cli failed'}\n`,
    )
    process.exitCode = 1
  }
}

export { runDemo }